//! Twin of `riderAlertDrawerParser.ts` for rider alert drawers and home announcements.
use super::news_flash_notices::{is_complete, rfc3339};
use super::strip_html::{collapse_line, inline_text, strip_html};
use crate::agencies::ScrapeOutcome;
use bytes::Bytes;
use regex::Regex;
use scraper::{ElementRef, Html, Node, Selector};
use serde_json::{Value, json};
use std::{collections::BTreeMap, error::Error, io};

const CATEGORY: &str = "rider-alert-drawer";
const MEDIA: &str = "img, iframe, video, object, embed, picture";

type RouteNames = BTreeMap<String, Vec<String>>;

fn invalid(message: &'static str) -> io::Error {
    io::Error::other(message)
}

fn selector(name: &str) -> Selector {
    Selector::parse(name).unwrap()
}

fn plain(element: ElementRef<'_>) -> String {
    collapse_line(&strip_html(&element.html()))
}

/// Template content never renders, so nothing inside one counts.
fn within<'a>(root: ElementRef<'a>, name: &str) -> Vec<ElementRef<'a>> {
    root.select(&selector(name))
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

fn web_link(href: &str, source: &str) -> Option<String> {
    if href.is_empty() || href.starts_with('#') {
        return None;
    }
    let link = reqwest::Url::parse(source).ok()?.join(href).ok()?;
    matches!(link.scheme(), "http" | "https").then(|| link.to_string())
}

struct Notice {
    title: String,
    lines: Vec<String>,
    links: Vec<String>,
    routes: Vec<String>,
}

/// The designator before a filter label's spaced dash.
fn designator(label: &str) -> &str {
    let spaced = Regex::new(r"\s+[-–—]\s+").unwrap();
    spaced.split(label).next().unwrap_or_default().trim()
}

/// Scope comes from the route filter tags. A tag the filter or the manifest cannot
/// name, or a number in the title that no tag covers, leaves the notice systemwide.
fn scope(
    item: ElementRef<'_>,
    title: &str,
    labels: &BTreeMap<String, String>,
    route_names: &RouteNames,
) -> Vec<String> {
    let mut routes: Vec<String> = Vec::new();
    let mut designators: Vec<String> = Vec::new();
    for class in item
        .value()
        .attr("class")
        .unwrap_or_default()
        .split_ascii_whitespace()
    {
        let Some(term) = class
            .strip_prefix("route-")
            .filter(|term| !term.is_empty() && term.bytes().all(|b| b.is_ascii_digit()))
        else {
            continue;
        };
        let name = labels
            .get(term)
            .map(|label| designator(label))
            .unwrap_or("");
        if name.is_empty() {
            return Vec::new();
        }
        designators.push(name.to_uppercase());
        let ids: Vec<String> = if route_names.is_empty() {
            vec![name.to_owned()]
        } else {
            route_names
                .iter()
                .filter(|(_, names)| names.iter().any(|candidate| candidate == name))
                .map(|(id, _)| id.clone())
                .collect()
        };
        if ids.is_empty() {
            return Vec::new();
        }
        for id in ids {
            if !routes.contains(&id) {
                routes.push(id);
            }
        }
    }
    let numbered = Regex::new(r"(?-u:\b)[0-9]+[A-Za-z]?(?-u:\b)").unwrap();
    let covered = numbered
        .find_iter(title)
        .all(|token| designators.contains(&token.as_str().to_uppercase()));
    if covered { routes } else { Vec::new() }
}

fn drawer_notices(
    document: &Html,
    source: &str,
    route_names: &RouteNames,
) -> Result<Vec<Notice>, io::Error> {
    let root = document.root_element();
    let drawers = within(root, ".sb-alert-drawer");
    let &[drawer] = drawers.as_slice() else {
        return Err(invalid("No rider alert list; recovery is unconfirmed"));
    };
    let lists = within(drawer, ".sb-alert-list");
    let &[list] = lists.as_slice() else {
        return Err(invalid("Unrecognized rider alert markup"));
    };
    let items = within(list, ".sb-alert-list__item");
    if within(root, ".sb-alert-list__item").len() != items.len() {
        return Err(invalid("Unrecognized rider alert markup"));
    }
    // The heading states how many alerts are listed, so a short or reshaped list fails.
    let counts: Vec<String> = within(drawer, ".sb-alert-drawer__top h2 span")
        .into_iter()
        .map(plain)
        .collect();
    if counts != [items.len().to_string()] {
        return Err(invalid("Rider alert count does not match the list"));
    }
    let labels: BTreeMap<String, String> = within(drawer, "option")
        .into_iter()
        .map(|option| {
            (
                option.value().attr("value").unwrap_or_default().to_owned(),
                plain(option),
            )
        })
        .collect();
    let more = within(drawer, ".sb-alert-drawer__bottom a")
        .into_iter()
        .find_map(|anchor| web_link(anchor.value().attr("href").unwrap_or_default(), source));
    items
        .into_iter()
        .map(|item| {
            let contents = within(item, ".sb-alert-list__content");
            let &[content] = contents.as_slice() else {
                return Err(invalid("Unrecognized rider alert"));
            };
            let mut lines = Vec::new();
            lines_of(content, &mut lines);
            let title = within(content, "strong")
                .first()
                .map(|strong| plain(*strong))
                .filter(|title| !title.is_empty())
                .or_else(|| lines.first().cloned())
                .unwrap_or_default();
            // An image-only alert still lists, pointing the rider at the page.
            if title.is_empty() && within(content, MEDIA).is_empty() {
                return Err(invalid("Incomplete rider alert"));
            }
            let routes = scope(item, &title, &labels, route_names);
            lines.retain(|line| {
                line.trim_end_matches(|c: char| c.is_whitespace() || matches!(c, '-' | '–' | '—'))
                    != title
            });
            Ok(Notice {
                title: if title.is_empty() {
                    "Rider alert".to_owned()
                } else {
                    title
                },
                lines,
                links: vec![format!(
                    "[Rider alerts]({})",
                    more.as_deref().unwrap_or(source)
                )],
                routes,
            })
        })
        .collect()
}

/// Announcements sit between the page top and the home banner, outside the alert drawer.
fn announcements(document: &Html, source: &str) -> Result<Vec<Notice>, io::Error> {
    let mains = within(document.root_element(), "main");
    let blocks: Vec<ElementRef<'_>> = match mains.as_slice() {
        &[main] => main.children().filter_map(ElementRef::wrap).collect(),
        _ => Vec::new(),
    };
    let banner = blocks
        .iter()
        .position(|block| {
            block
                .value()
                .attr("class")
                .unwrap_or_default()
                .split_ascii_whitespace()
                .any(|class| class == "sb-banner--home")
        })
        .ok_or_else(|| invalid("Unrecognized announcement layout"))?;
    let mut notices = Vec::new();
    for &block in &blocks[..banner] {
        let mut lines = Vec::new();
        if !matches!(block.value().name(), "script" | "style" | "template") {
            lines_of(block, &mut lines);
        }
        if lines.is_empty() && within(block, MEDIA).is_empty() {
            continue;
        }
        let title = within(block, "h1, h2, h3, h4, h5, h6")
            .first()
            .map(|heading| plain(*heading))
            .filter(|title| !title.is_empty())
            .or_else(|| lines.first().cloned())
            .unwrap_or_else(|| "Announcement".to_owned());
        let mut links: Vec<String> = within(block, "a")
            .into_iter()
            .filter_map(|anchor| {
                let link = web_link(anchor.value().attr("href").unwrap_or_default(), source)?;
                let text = plain(anchor);
                let text = if text.is_empty() { "Details" } else { &text };
                Some(format!("[{text}]({link})"))
            })
            .collect();
        if links.is_empty() {
            links.push(format!("[Details]({source})"));
        }
        lines.retain(|line| *line != title);
        notices.push(Notice {
            title,
            lines,
            links,
            routes: Vec::new(),
        });
    }
    Ok(notices)
}

/// Returns every listed alert and announcement, with no stated period.
pub fn decode(html: &str, source: &str, route_names: &RouteNames) -> Result<Value, io::Error> {
    if !is_complete(html) {
        return Err(invalid("Truncated rider alert page"));
    }
    let mut document = Html::parse_document(html);
    drop_noscript(&mut document);
    let mut notices = announcements(&document, source)?;
    notices.extend(drawer_notices(&document, source, route_names)?);
    struct Listed {
        id: String,
        title: String,
        description: String,
        routes: Vec<String>,
    }
    let mut listed: Vec<Listed> = Vec::new();
    // Numbering repeated titles from the bottom keeps the older notices' IDs.
    for mut notice in notices.into_iter().rev() {
        notice.lines.append(&mut notice.links);
        let description = notice.lines.join("\n");
        let base = format!("{source}#{}", slug(&notice.title));
        let mut id = base.clone();
        let mut copy = 2;
        while listed.iter().any(|other| other.id == id) {
            id = format!("{base}-{copy}");
            copy += 1;
        }
        listed.push(Listed {
            id,
            title: notice.title,
            description,
            routes: notice.routes,
        });
    }
    let alerts: Vec<Value> = listed
        .into_iter()
        .rev()
        .map(|notice| {
            json!({
                "id": notice.id,
                "title": notice.title,
                "description": notice.description,
                "effect": "UNKNOWN_EFFECT",
                "category": CATEGORY,
                "routes": notice.routes,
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
    route_names: &RouteNames,
) -> Result<ScrapeOutcome, Box<dyn Error + Send + Sync>> {
    let html = String::from_utf8(client.download(url, 8 * 1024 * 1024).await?.to_vec())?;
    let alerts = decode(&html, url, route_names).map_err(|_| crate::upstream::Failure::Decode)?;
    Ok(ScrapeOutcome {
        bytes: Bytes::from(serde_json::to_vec(&alerts)?),
        partial: false,
        content_type: "application/json",
    })
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    #[test]
    fn test_matches_the_shared_rider_alert_drawer_contract() {
        let contract: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/rider-alert-drawer/contract.json"
        ))
        .unwrap();
        let shared = &contract["notice"];
        let route_names = serde_json::from_value(contract["routeNames"].clone()).unwrap();
        for entry in contract["cases"].as_array().unwrap() {
            let result = super::decode(
                entry["html"].as_str().unwrap(),
                contract["source"].as_str().unwrap(),
                &route_names,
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
                        "routes": notice["routeIds"],
                        "stopScoped": shared["stopScoped"],
                        "start_time": super::rfc3339(shared["startsAt"].as_i64().unwrap()),
                    })
                })
                .collect();
            assert_eq!(result.unwrap(), json!(expected), "{}", entry["name"]);
        }
    }
}
