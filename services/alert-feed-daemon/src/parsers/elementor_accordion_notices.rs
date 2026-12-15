//! Twin of `elementorAccordionNoticesParser.ts` for Elementor bulletin boards.
use super::news_flash_notices::{is_complete, rfc3339};
use super::strip_html::{collapse_line, inline_text, strip_html};
use crate::agencies::ScrapeOutcome;
use bytes::Bytes;
use scraper::{ElementRef, Html, Node, Selector};
use serde_json::{Value, json};
use std::{error::Error, io};

const CATEGORY: &str = "elementor-accordion-notices";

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

fn lines_of(root: ElementRef<'_>, lines: &mut Vec<String>) {
    for child in root.children() {
        if let Node::Text(text) = child.value() {
            let text = collapse_line(text);
            if !text.is_empty() {
                lines.push(text);
            }
            continue;
        }
        let Some(element) = ElementRef::wrap(child) else {
            continue;
        };
        match element.value().name() {
            "script" | "style" | "template" | "noscript" => {}
            "div" | "section" | "article" | "ul" | "ol" | "table" | "thead" | "tbody" | "tfoot" => {
                lines_of(element, lines)
            }
            name => {
                // A timetable row is one line; plain text would glue its cells together.
                let text = if name == "tr" {
                    inline_text(element.children())
                } else {
                    plain(element)
                };
                if !text.is_empty() {
                    lines.push(text);
                }
            }
        }
    }
}

fn slug(title: &str) -> String {
    let slug = title
        .to_lowercase()
        .split(|c: char| !c.is_ascii_lowercase() && !c.is_ascii_digit())
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    if slug.is_empty() {
        "notice".to_owned()
    } else {
        slug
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

struct Notice {
    id: String,
    title: String,
    description: String,
}

/// Returns every listed bulletin as systemwide, with no stated period.
pub fn decode(html: &str, source: &str) -> Result<Value, io::Error> {
    if !is_complete(html) {
        return Err(io::Error::other("Truncated bulletin page"));
    }
    let mut document = Html::parse_document(html);
    drop_noscript(&mut document);
    let selector = |name: &str| Selector::parse(name).unwrap();
    let (title_selector, body_selector, media) = (
        selector(".elementor-tab-title"),
        selector(".elementor-tab-content"),
        selector("img, iframe, video, object, embed"),
    );
    let items = within(
        document.root_element(),
        &selector(".elementor-accordion-item"),
    );
    if items.is_empty() {
        return Err(io::Error::other(
            "No bulletin items; recovery is unconfirmed",
        ));
    }
    // A bulletin in markup the items don't cover would otherwise vanish from the board.
    let count = |selector: &Selector| within(document.root_element(), selector).len();
    if count(&title_selector) != items.len()
        || count(&body_selector) != items.len()
        || count(&selector(".e-n-accordion-item")) != 0
    {
        return Err(io::Error::other("Unrecognized bulletin markup"));
    }
    let mut notices: Vec<Notice> = Vec::new();
    // Boards list newest first. Numbering repeated titles from the bottom keeps the
    // older notices' IDs when the operator reuses a title for a new one.
    for item in items.into_iter().rev() {
        let titles = within(item, &title_selector);
        let bodies = within(item, &body_selector);
        let (&[title], &[body]) = (titles.as_slice(), bodies.as_slice()) else {
            return Err(io::Error::other("Unrecognized bulletin item"));
        };
        let title = plain(title);
        let mut lines = Vec::new();
        lines_of(body, &mut lines);
        // An image-only bulletin still lists, pointing the rider at the page.
        if title.is_empty() || (lines.is_empty() && within(body, &media).is_empty()) {
            return Err(io::Error::other("Incomplete bulletin item"));
        }
        lines.push(format!("[Rider alerts]({source})"));
        let description = lines.join("\n");
        let base = format!("{source}#{}", slug(&title));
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
                title,
                description,
            });
        }
    }
    let alerts: Vec<Value> = notices
        .into_iter()
        .rev()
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
    fn test_matches_the_shared_elementor_accordion_contract() {
        let contract: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/elementor-accordion-notices/contract.json"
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
