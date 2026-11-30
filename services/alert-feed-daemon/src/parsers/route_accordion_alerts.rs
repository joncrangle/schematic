//! Twin of `routeAccordionAlertsParser.ts` for advisories listed in per-route accordions.
use super::strip_html::{collapse_line, is_js_space, strip_html};
use crate::agencies::ScrapeOutcome;
use crate::util::zone::Zone;
use bytes::Bytes;
use chrono::{NaiveDate, TimeZone};
use regex::{Captures, Regex};
use scraper::{ElementRef, Html, Node, Selector};
use serde_json::{Value, json};
use std::{error::Error, io};

const MONTHS: [&str; 12] = [
    "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
];
// Captions arrive with whitespace collapsed, and ASCII-only matching mirrors the TypeScript twin.
const STAMP: &str = r"(?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?,? +)?([a-z]{3})[a-z]*\.? +([0-9]{1,2}),? +([0-9]{4}) +([0-9]{1,2}):([0-9]{2}) *([ap])m";
/// A section title that names advisories without stating one.
const SECTION_TITLE: &str = r"(?i-u)\balerts (?:&|and) detours\b";
const ADVISORY: &str = r"(?i-u)\b(?:detour|suspen|cancel|delay|closed|closure|disrupt|emergency|snow|no service|not (?:currently )?(?:be |being )?(?:served|running|operating)|will not (?:run|operate))";

fn plain(element: ElementRef<'_>) -> String {
    collapse_line(&strip_html(&element.html()))
}

/// Template content never renders, so nothing inside one counts.
fn is_inert(element: &ElementRef<'_>) -> bool {
    element
        .ancestors()
        .filter_map(ElementRef::wrap)
        .any(|ancestor| ancestor.value().name() == "template")
}

fn within<'a>(root: ElementRef<'a>, selector: &Selector) -> Vec<ElementRef<'a>> {
    root.select(selector)
        .filter(|element| !is_inert(element))
        .collect()
}

/// Only whitespace and comments may follow the closing tag.
fn is_complete(html: &str) -> bool {
    Regex::new(r"(?i-u)</html")
        .unwrap()
        .find_iter(html)
        .any(|tag| {
            let Some(mut rest) = html[tag.end()..]
                .trim_start_matches(is_js_space)
                .strip_prefix('>')
            else {
                return false;
            };
            loop {
                rest = rest.trim_start_matches(is_js_space);
                if rest.is_empty() {
                    return true;
                }
                match rest
                    .strip_prefix("<!--")
                    .and_then(|comment| comment.split_once("-->"))
                {
                    Some((_, after)) => rest = after,
                    None => return false,
                }
            }
        })
}

/// Whether anything outside the skipped elements says something this parser does not read.
fn has_unread_content(element: ElementRef<'_>, skip: &dyn Fn(ElementRef<'_>) -> bool) -> bool {
    if skip(element) {
        return false;
    }
    match element.value().name() {
        "script" | "style" | "template" => return false,
        "img" | "iframe" | "object" | "embed" | "video" | "picture" | "svg" | "canvas" => {
            return true;
        }
        _ => {}
    }
    holds_unread_content(element, skip)
}

fn holds_unread_content(element: ElementRef<'_>, skip: &dyn Fn(ElementRef<'_>) -> bool) -> bool {
    element.children().any(|child| match child.value() {
        Node::Text(text) => !text.trim_matches(is_js_space).is_empty(),
        _ => ElementRef::wrap(child).is_some_and(|child| has_unread_content(child, skip)),
    })
}

fn is_read_part(element: ElementRef<'_>) -> bool {
    element
        .value()
        .classes()
        .any(|class| class == "accordion-toggle" || class == "alert-item")
}

/// A list entry that is only a link is a menu entry, not an advisory.
fn is_menu_entry(element: ElementRef<'_>) -> bool {
    if element.value().name() != "li" {
        return false;
    }
    let said: Vec<_> = element
        .children()
        .filter(|child| match child.value() {
            Node::Text(text) => !text.trim_matches(is_js_space).is_empty(),
            _ => {
                ElementRef::wrap(*child).is_some_and(|child| has_unread_content(child, &|_| false))
            }
        })
        .collect();
    matches!(said.as_slice(), [only] if ElementRef::wrap(*only)
        .is_some_and(|only| only.value().name() == "a"))
}

/// Text of the content column around the groups, leaving out menus.
fn surrounding_text(element: ElementRef<'_>, groups: &[ElementRef<'_>], parts: &mut Vec<String>) {
    if groups.contains(&element)
        || matches!(
            element.value().name(),
            "script" | "style" | "template" | "nav"
        )
        || is_menu_entry(element)
    {
        return;
    }
    for child in element.children() {
        match child.value() {
            Node::Text(text) => parts.push(text.to_string()),
            _ => {
                if let Some(child) = ElementRef::wrap(child) {
                    surrounding_text(child, groups, parts);
                }
            }
        }
    }
}

fn content_column(group: ElementRef<'_>) -> ElementRef<'_> {
    std::iter::once(group)
        .chain(group.ancestors().filter_map(ElementRef::wrap))
        .find(|element| matches!(element.value().name(), "main" | "body"))
        .unwrap_or(group)
}

/// The item's text without the heading that states its period.
fn body_text(item: ElementRef<'_>, heading: Option<ElementRef<'_>>) -> String {
    let inner: String = item
        .children()
        .filter_map(|child| match child.value() {
            Node::Text(text) => Some(
                text.replace('&', "&amp;")
                    .replace('<', "&lt;")
                    .replace('>', "&gt;"),
            ),
            _ => ElementRef::wrap(child)
                .filter(|element| Some(*element) != heading)
                .map(|element| element.html()),
        })
        .collect();
    strip_html(&format!("<li>{inner}</li>"))
}

fn instant(captures: &Captures<'_>, first: usize, zone: Zone) -> Option<i64> {
    let word = captures[first].to_lowercase();
    let month = MONTHS.iter().position(|name| *name == word)? as u32 + 1;
    let hour: u32 = captures[first + 3].parse().ok()?;
    if !(1..=12).contains(&hour) {
        return None;
    }
    let afternoon = if captures[first + 5].eq_ignore_ascii_case("p") {
        12
    } else {
        0
    };
    let local = NaiveDate::from_ymd_opt(
        captures[first + 2].parse().ok()?,
        month,
        captures[first + 1].parse().ok()?,
    )?
    .and_hms_opt(hour % 12 + afternoon, captures[first + 4].parse().ok()?, 0)?;
    zone.from_local_datetime(&local)
        .earliest()
        .map(|date| date.timestamp_millis())
}

fn period(caption: &str, zone: Zone) -> Option<(i64, Option<i64>)> {
    let pattern = Regex::new(&format!(
        r"(?i-u)^{STAMP} *- *(?:until further notice|{STAMP})$"
    ))
    .unwrap();
    let captures = pattern.captures(caption)?;
    let starts_at = instant(&captures, 1, zone)?;
    if captures.get(7).is_none() {
        return Some((starts_at, None));
    }
    let ends_at = instant(&captures, 7, zone).filter(|ends_at| *ends_at > starts_at)?;
    Some((starts_at, Some(ends_at)))
}

fn identity_hash(value: &str) -> String {
    let hash = value.bytes().fold(2_166_136_261_u32, |hash, byte| {
        (hash ^ u32::from(byte)).wrapping_mul(16_777_619)
    });
    format!("{hash:08x}")
}

fn rfc3339(millis: i64) -> String {
    chrono::DateTime::from_timestamp_millis(millis)
        .unwrap_or_default()
        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

struct Notice {
    key: (i64, Option<i64>, String),
    routes: Vec<String>,
}

/// Returns the notices and whether anything on the page went unread.
pub fn decode(html: &str, source: &str, zone: Zone) -> Result<(Value, bool), io::Error> {
    if !is_complete(html) {
        return Err(io::Error::other("Truncated advisory page"));
    }
    let document = Html::parse_document(html);
    let selector = |name: &str| Selector::parse(name).unwrap();
    let groups = within(document.root_element(), &selector(".alerts-accordion"));
    if groups.is_empty() {
        return Err(io::Error::other(
            "No route advisory groups; recovery is unconfirmed",
        ));
    }
    let mut around = Vec::new();
    surrounding_text(content_column(groups[0]), &groups, &mut around);
    let around = collapse_line(&around.join(" "));
    let around = Regex::new(SECTION_TITLE).unwrap().replace_all(&around, "");
    let mut partial = Regex::new(ADVISORY).unwrap().is_match(&around)
        || groups
            .iter()
            .filter_map(|group| group.parent().and_then(ElementRef::wrap))
            .any(|container| has_unread_content(container, &|element| groups.contains(&element)))
        || groups
            .iter()
            .any(|group| holds_unread_content(*group, &is_read_part));
    let (number_selector, count_selector, item_selector) = (
        selector(".route-number"),
        selector(".number-alerts"),
        selector(".alert-item"),
    );
    let route_pattern = Regex::new(r"^[0-9A-Z]{1,5}$").unwrap();
    let count_pattern = Regex::new(r"(?i-u)^([0-9]+) Alerts?$").unwrap();
    let mut grouped = 0;
    let mut notices: Vec<Notice> = Vec::new();
    for group in &groups {
        let numbers = within(*group, &number_selector);
        let label = match numbers.as_slice() {
            [number] => plain(*number).to_uppercase(),
            _ => String::new(),
        };
        // A label without a digit may name the whole network, so it must not narrow its notices.
        let route = (route_pattern.is_match(&label) && label.bytes().any(|b| b.is_ascii_digit()))
            .then_some(label);
        let items = within(*group, &item_selector);
        grouped += items.len();
        let counts = within(*group, &count_selector);
        let stated = match counts.as_slice() {
            [count] => count_pattern
                .captures(&plain(*count))
                .and_then(|m| m[1].parse::<usize>().ok()),
            _ => None,
        };
        partial |= items.is_empty() || stated != Some(items.len());
        partial |= route.is_none();
        for item in items {
            let heading = item
                .children()
                .filter_map(ElementRef::wrap)
                .find(|child| child.value().name() == "b");
            let caption = heading.map(plain).unwrap_or_default();
            let span = period(&caption, zone);
            partial |= span.is_none();
            // A heading that is not a period is part of the advisory.
            let body = body_text(item, heading.filter(|_| span.is_some()));
            let (starts_at, ends_at) = span.unwrap_or((0, None));
            partial |= body.is_empty();
            let description = if body.is_empty() { caption } else { body };
            if description.is_empty() {
                continue;
            }
            let key = (starts_at, ends_at, description);
            // One notice repeated under several routes is one rider-facing alert.
            if let Some(existing) = notices.iter_mut().find(|notice| notice.key == key) {
                // An empty list is network scope, which a routed copy never narrows.
                match &route {
                    None => existing.routes.clear(),
                    Some(route)
                        if !existing.routes.is_empty() && !existing.routes.contains(route) =>
                    {
                        existing.routes.push(route.clone());
                    }
                    Some(_) => {}
                }
                continue;
            }
            notices.push(Notice {
                key,
                routes: route.iter().cloned().collect(),
            });
        }
    }
    partial |= grouped != within(document.root_element(), &item_selector).len();
    let alerts: Vec<Value> = notices
        .into_iter()
        .map(|notice| {
            let (starts_at, ends_at, description) = notice.key;
            let closing = ends_at.map(|end| end.to_string()).unwrap_or_default();
            let identity = identity_hash(&format!("{starts_at}|{closing}|{description}"));
            let mut alert = json!({
                "id": format!("{source}#{identity}"),
                "title": description.split('\n').next().unwrap_or_default(),
                "description": description,
                "routes": notice.routes,
                "start_time": rfc3339(starts_at),
            });
            if let Some(ends_at) = ends_at {
                alert["expires_at"] = json!(rfc3339(ends_at));
            }
            alert
        })
        .collect();
    Ok((json!(alerts), partial))
}

pub async fn scrape(
    client: &crate::upstream::Client,
    url: &str,
    zone: Zone,
) -> Result<ScrapeOutcome, Box<dyn Error + Send + Sync>> {
    let html = String::from_utf8(client.download(url, 8 * 1024 * 1024).await?.to_vec())?;
    let (alerts, partial) =
        decode(&html, url, zone).map_err(|_| crate::upstream::Failure::Decode)?;
    Ok(ScrapeOutcome {
        bytes: Bytes::from(serde_json::to_vec(&alerts)?),
        partial,
        content_type: "application/json",
    })
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    #[test]
    fn test_matches_the_shared_route_accordion_alerts_contract() {
        let contract: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/route-accordion-alerts/contract.json"
        ))
        .unwrap();
        let zone: crate::util::zone::Zone = contract["timeZone"].as_str().unwrap().parse().unwrap();
        for entry in contract["cases"].as_array().unwrap() {
            let result = super::decode(
                entry["html"].as_str().unwrap(),
                contract["source"].as_str().unwrap(),
                zone,
            );
            if entry["error"] == true {
                assert!(result.is_err(), "{}", entry["name"]);
                continue;
            }
            let (alerts, partial) = result.unwrap();
            let expected: Vec<_> = entry["notices"]
                .as_array()
                .unwrap()
                .iter()
                .map(|notice| {
                    let mut alert = json!({
                        "id": notice["id"],
                        "title": notice["title"],
                        "description": notice["description"],
                        "routes": notice["routeIds"],
                        "start_time": super::rfc3339(notice["startsAt"].as_i64().unwrap()),
                    });
                    if let Some(end) = notice["endsAt"].as_i64() {
                        alert["expires_at"] = json!(super::rfc3339(end));
                    }
                    alert
                })
                .collect();
            assert_eq!(alerts, json!(expected), "{}", entry["name"]);
            assert_eq!(partial, entry["partial"] == true, "{}", entry["name"]);
        }
    }
}
