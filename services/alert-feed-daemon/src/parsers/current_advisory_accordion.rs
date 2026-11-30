//! Twin of `currentAdvisoryAccordionParser.ts` for advisory accordion boards.
use super::news_flash_notices::{ascii_regex, is_complete, rfc3339};
use super::strip_html::{collapse_line, strip_html};
use crate::agencies::ScrapeOutcome;
use bytes::Bytes;
use regex::Regex;
use scraper::{ElementRef, Html, Node, Selector};
use serde_json::{Value, json};
use std::{error::Error, io};

const CATEGORY: &str = "current-advisory-accordion";
const MEDIA: &str = "img, iframe, video, object, embed";

fn plain(element: ElementRef<'_>) -> String {
    collapse_line(&strip_html(&element.html()))
}

/// Template content never renders, so nothing inside one counts.
fn within<'a>(root: ElementRef<'a>, selector: &Selector) -> Vec<ElementRef<'a>> {
    root.select(selector)
        .filter(|element| {
            !element
                .ancestors()
                .filter_map(ElementRef::wrap)
                .any(|ancestor| ancestor.value().name() == "template")
        })
        .collect()
}

#[derive(Default)]
struct Section {
    lines: Vec<String>,
    media: bool,
}

fn flush(sections: &mut Vec<Section>, current: &mut Section) {
    let section = std::mem::take(current);
    if !section.lines.is_empty() || section.media {
        sections.push(section);
    }
}

/// Whether a paragraph's first line is wholly bold, which editors use as a notice title.
fn opens_bold(paragraph: ElementRef<'_>) -> bool {
    /// Returns true once the first line has ended.
    fn walk(element: ElementRef<'_>, bold: bool, seen: &mut bool, plain_text: &mut bool) -> bool {
        for child in element.children() {
            if let Node::Text(text) = child.value() {
                if !collapse_line(text).is_empty() {
                    *seen = true;
                    *plain_text |= !bold;
                }
                continue;
            }
            let Some(child) = ElementRef::wrap(child) else {
                continue;
            };
            let name = child.value().name();
            if matches!(name, "script" | "style" | "template") {
                continue;
            }
            let ended = if name == "br" {
                *seen
            } else {
                walk(
                    child,
                    bold || matches!(name, "b" | "strong"),
                    seen,
                    plain_text,
                )
            };
            if ended {
                return true;
            }
        }
        false
    }
    let (mut seen, mut plain_text) = (false, false);
    walk(paragraph, false, &mut seen, &mut plain_text);
    seen && !plain_text
}

/// How a board walk treats an element: leave it out, or keep its sections to itself.
#[derive(Clone, Copy)]
enum Role {
    Skip,
    Apart,
}

struct Walker<'a> {
    rule_line: &'a Regex,
    media: &'a Selector,
    roles: &'a [(ElementRef<'a>, Role)],
    sections: Vec<Section>,
    current: Section,
}

impl Walker<'_> {
    fn role(&self, element: ElementRef<'_>) -> Option<Role> {
        self.roles
            .iter()
            .find(|(other, _)| other.id() == element.id())
            .map(|(_, role)| *role)
    }

    /// Notices are separated by rules, headings, or bold titles, whichever the editor used.
    fn walk(&mut self, node: ElementRef<'_>) {
        for child in node.children() {
            if let Node::Text(text) = child.value() {
                let text = collapse_line(text);
                if !text.is_empty() {
                    self.current.lines.push(text);
                }
                continue;
            }
            let Some(element) = ElementRef::wrap(child) else {
                continue;
            };
            let name = element.value().name();
            if matches!(name, "script" | "style" | "template") {
                continue;
            }
            match self.role(element) {
                Some(Role::Skip) => continue,
                Some(Role::Apart) => {
                    flush(&mut self.sections, &mut self.current);
                    self.walk(element);
                    flush(&mut self.sections, &mut self.current);
                    continue;
                }
                None => {}
            }
            if matches!(name, "div" | "section" | "article")
                || element
                    .descendants()
                    .filter_map(ElementRef::wrap)
                    .any(|descendant| self.role(descendant).is_some())
            {
                self.walk(element);
                continue;
            }
            let text = plain(element);
            if name == "hr" || self.rule_line.is_match(&text) {
                flush(&mut self.sections, &mut self.current);
                continue;
            }
            let heading = matches!(name, "h1" | "h2" | "h3" | "h4" | "h5" | "h6");
            let bold_title = name == "p"
                && self.current.lines.len() > 1
                && !text.ends_with(':')
                && opens_bold(element);
            if (heading || bold_title) && !text.is_empty() {
                flush(&mut self.sections, &mut self.current);
            }
            if !text.is_empty() {
                self.current.lines.push(text);
            }
            if self.media.matches(&element) || !within(element, self.media).is_empty() {
                self.current.media = true;
            }
        }
    }
}

fn sections_of<'a>(
    root: ElementRef<'a>,
    rule_line: &'a Regex,
    media: &'a Selector,
    roles: &'a [(ElementRef<'a>, Role)],
) -> Vec<Section> {
    let mut walker = Walker {
        rule_line,
        media,
        roles,
        sections: Vec::new(),
        current: Section::default(),
    };
    walker.walk(root);
    flush(&mut walker.sections, &mut walker.current);
    walker.sections
}

fn slug(title: &str) -> String {
    title
        .to_lowercase()
        .split(|c: char| !c.is_ascii_lowercase() && !c.is_ascii_digit())
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join("-")
}

struct Notice {
    id: String,
    title: String,
    description: String,
}

fn add(notices: &mut Vec<Notice>, sections: Vec<Section>, heading: &str, source: &str) {
    let mut previous_title = None;
    for section in sections {
        // Media without text cannot be read, so the board's own heading points to it.
        let title = section.lines.first().map_or(heading, String::as_str);
        let lowered = title.to_lowercase();
        // Editors repeat a title in bold; alone it is not another notice.
        if section.lines.len() == 1 && previous_title.as_ref() == Some(&lowered) {
            continue;
        }
        previous_title = Some(lowered.clone());
        let advisories = format!("[Advisories]({source})");
        let description = section
            .lines
            .iter()
            .skip(1)
            .filter(|line| line.to_lowercase() != lowered)
            .map(String::as_str)
            .chain([advisories.as_str()])
            .collect::<Vec<_>>()
            .join("\n");
        let base = format!("{source}#{}", slug(title));
        let mut id = base.clone();
        let mut copy = 2;
        let mut duplicate = false;
        while let Some(other) = notices.iter().find(|notice| notice.id == id) {
            if other.title == title && other.description == description {
                duplicate = true;
                break;
            }
            id = format!("{base}-{copy}");
            copy += 1;
        }
        if !duplicate {
            notices.push(Notice {
                id,
                title: title.to_owned(),
                description,
            });
        }
    }
}

/// `<noscript>` never renders for a scripted rider, and each twin serializes it differently.
fn drop_noscript(document: &mut Html) {
    let ids: Vec<_> = document
        .tree
        .nodes()
        .filter(|node| {
            node.value()
                .as_element()
                .is_some_and(|element| element.name() == "noscript")
        })
        .map(|node| node.id())
        .collect();
    for id in ids {
        if let Some(mut node) = document.tree.get_mut(id) {
            node.detach();
        }
    }
}

/// Returns every current notice as systemwide, with no stated period.
pub fn decode(html: &str, source: &str) -> Result<Value, io::Error> {
    if !is_complete(html) {
        return Err(io::Error::other("Truncated advisory page"));
    }
    let mut document = Html::parse_document(html);
    drop_noscript(&mut document);
    let selector = |name: &str| Selector::parse(name).unwrap();
    let (board_title, card_selector, header_selector, button, body_selector, media) = (
        selector(".widget-title"),
        selector(".card"),
        selector(".card-header"),
        selector("button"),
        selector(".card-body"),
        selector(MEDIA),
    );
    let advisory = ascii_regex(r"\badvisor(?:y|ies)\b");
    let archive = ascii_regex(r"^(?:completed|archived|past|expired)\b");
    let rule_line = ascii_regex(r"^_{5,}$");
    let mut current_cards = 0;
    let mut notices: Vec<Notice> = Vec::new();
    for board in within(document.root_element(), &selector(".accordion")) {
        let Some(title) = within(board, &board_title)
            .into_iter()
            .find(|title| advisory.is_match(&plain(*title)))
        else {
            continue;
        };
        let mut roles = vec![(title, Role::Skip)];
        let mut current = Vec::new();
        for card in within(board, &card_selector) {
            let toggle = within(card, &header_selector)
                .first()
                .and_then(|header| within(*header, &button).first().copied());
            let bodies = within(card, &body_selector);
            let (Some(toggle), &[body]) = (toggle, bodies.as_slice()) else {
                return Err(io::Error::other("Unrecognized advisory card"));
            };
            if archive.is_match(&plain(toggle)) {
                roles.push((card, Role::Skip));
                continue;
            }
            roles.extend([
                (card, Role::Apart),
                (toggle, Role::Skip),
                (body, Role::Skip),
            ]);
            current.push(body);
        }
        current_cards += current.len();
        let heading = plain(title);
        // Whatever the board holds beside its cards' own parts is a notice too.
        let loose = sections_of(board, &rule_line, &media, &roles);
        add(&mut notices, loose, &heading, source);
        for body in current {
            let sections = sections_of(body, &rule_line, &media, &[]);
            add(&mut notices, sections, &heading, source);
        }
    }
    if current_cards == 0 && notices.is_empty() {
        return Err(io::Error::other(
            "No current advisory card; recovery is unconfirmed",
        ));
    }
    let alerts: Vec<Value> = notices
        .into_iter()
        .map(|notice| {
            json!({
                "id": notice.id,
                "title": notice.title,
                "description": notice.description,
                "effect": "UNKNOWN_EFFECT",
                "category": CATEGORY,
                "routes": [],
                "stopScoped": false,
                "start_time": rfc3339(0),
            })
        })
        .collect();
    Ok(json!(alerts))
}

pub async fn scrape(
    client: &crate::upstream::Client,
    url: &str,
) -> Result<ScrapeOutcome, Box<dyn Error + Send + Sync>> {
    let html = String::from_utf8(client.download(url, 8 * 1024 * 1024).await?.to_vec())?;
    let alerts = decode(&html, url).map_err(|_| crate::upstream::Failure::Decode)?;
    Ok(ScrapeOutcome {
        bytes: Bytes::from(serde_json::to_vec(&alerts)?),
        // The board cannot prove that service it does not mention is unaffected.
        partial: true,
        content_type: "application/json",
    })
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    #[test]
    fn test_matches_the_shared_current_advisory_accordion_contract() {
        let contract: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/current-advisory-accordion/contract.json"
        ))
        .unwrap();
        let shared = &contract["notice"];
        for entry in contract["cases"].as_array().unwrap() {
            let result = super::decode(
                entry["html"].as_str().unwrap(),
                contract["source"].as_str().unwrap(),
            );
            if entry["error"] == true {
                assert!(result.is_err(), "{}", entry["name"]);
                continue;
            }
            let expected: Vec<_> = entry["notices"]
                .as_array()
                .unwrap()
                .iter()
                .map(|notice| {
                    json!({
                        "id": notice["id"],
                        "title": notice["title"],
                        "description": notice["description"],
                        "effect": shared["effect"],
                        "category": shared["category"],
                        "routes": shared["routeIds"],
                        "stopScoped": shared["stopScoped"],
                        "start_time": super::rfc3339(shared["startsAt"].as_i64().unwrap()),
                    })
                })
                .collect();
            assert_eq!(result.unwrap(), json!(expected), "{}", entry["name"]);
        }
    }
}
