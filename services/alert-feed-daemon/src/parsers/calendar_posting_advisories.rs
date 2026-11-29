//! Twin of `calendarPostingAdvisoriesParser.ts` for calendar-posting advisory lists.
use super::strip_html::strip_html;
use crate::agencies::ScrapeOutcome;
use bytes::Bytes;
use chrono::{NaiveDate, TimeZone};
use chrono_tz::Tz;
use regex::Regex;
use scraper::{ElementRef, Html, Node, Selector};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    error::Error,
    io,
    sync::LazyLock,
};

static ENTRY_ID: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[?&]calendar_entry_id=([0-9]+)(?:&|$)").unwrap());
static ROUTE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[?&]route=([^&#]+)").unwrap());
static MANIFEST: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*(?:[0-9]+\s*,\s*)+$").unwrap());
static NUMBER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[0-9]+").unwrap());
static STAMP: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^[A-Za-z]{3}, ([A-Za-z]+) ([0-9]{1,2}) ([0-9]{1,2}):([0-9]{2}) ([AP])M ([0-9]{4})$",
    )
    .unwrap()
});

const MONTHS: [&str; 12] = [
    "january",
    "february",
    "march",
    "april",
    "may",
    "june",
    "july",
    "august",
    "september",
    "october",
    "november",
    "december",
];

struct Posting<'a> {
    entry_id: String,
    routes: ElementRef<'a>,
    detail: ElementRef<'a>,
    title: ElementRef<'a>,
}

fn child_elements<'a>(
    element: ElementRef<'a>,
    tag: &'static str,
) -> impl Iterator<Item = ElementRef<'a>> {
    element
        .children()
        .filter_map(ElementRef::wrap)
        .filter(move |child| child.value().name() == tag)
}

fn entry_id(link: ElementRef<'_>) -> Option<String> {
    let href = link.value().attr("href")?;
    Some(ENTRY_ID.captures(href)?[1].to_owned())
}

fn collapse(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn element_text(element: ElementRef<'_>) -> String {
    let text = strip_html(&element.html());
    if matches!(
        element.value().name(),
        "br" | "div" | "li" | "ol" | "p" | "ul"
    ) {
        format!(" {text} ")
    } else {
        text
    }
}

/// A child node's text: raw for text nodes, recovered markup for elements, nothing for comments.
macro_rules! text_of {
    ($node:expr) => {
        match $node.value() {
            Node::Text(text) => text.to_string(),
            _ => ElementRef::wrap($node)
                .map(element_text)
                .unwrap_or_default(),
        }
    };
}

fn text_without_captions(element: ElementRef<'_>) -> String {
    element
        .children()
        .map(|child| match child.value() {
            Node::Text(text) => text.to_string(),
            _ => ElementRef::wrap(child)
                .filter(|child| child.value().name() != "caption")
                .map(text_without_captions)
                .unwrap_or_default(),
        })
        .collect()
}

fn posting(table: ElementRef<'_>) -> Option<Posting<'_>> {
    let rows: Vec<_> = std::iter::once(table)
        .chain(child_elements(table, "tbody"))
        .flat_map(|parent| child_elements(parent, "tr"))
        .collect();
    let [row] = rows.as_slice() else {
        return None;
    };
    let cells: Vec<_> = child_elements(*row, "td").collect();
    let [routes, detail] = cells.as_slice() else {
        return None;
    };
    let (title, entry_id) =
        child_elements(*detail, "a").find_map(|link| Some((link, entry_id(link)?)))?;
    Some(Posting {
        entry_id,
        routes: *routes,
        detail: *detail,
        title,
    })
}

fn stamp(text: &str, zone: Tz) -> Option<i64> {
    let m = STAMP.captures(text)?;
    let word = m[1].to_lowercase();
    let month = MONTHS.iter().position(|name| *name == word)? as u32 + 1;
    let hour: u32 = m[3].parse().ok()?;
    if !(1..=12).contains(&hour) {
        return None;
    }
    let clock = hour % 12 + if &m[5] == "P" { 12 } else { 0 };
    let local = NaiveDate::from_ymd_opt(m[6].parse().ok()?, month, m[2].parse().ok()?)?
        .and_hms_opt(clock, m[4].parse().ok()?, 0)?;
    zone.from_local_datetime(&local)
        .earliest()
        .map(|date| date.timestamp_millis())
}

/// `Starting: <date>` stays open while listed; `<date> to <date>` is a bounded window.
fn period(text: &str, zone: Tz) -> Option<(i64, Option<i64>)> {
    if let Some(start) = text.strip_prefix("Starting: ") {
        return Some((stamp(start, zone)?, None));
    }
    let parts: Vec<_> = text.split(" to ").collect();
    let [from, to] = parts.as_slice() else {
        return None;
    };
    let (start, end) = (stamp(from, zone)?, stamp(to, zone)?);
    (end >= start).then_some((start, Some(end)))
}

fn rfc3339(millis: i64) -> Option<String> {
    chrono::DateTime::from_timestamp_millis(millis)
        .map(|date| date.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
}

/// Returns the notices and whether an unmapped route or unreadable period left the read partial.
pub fn decode(
    html: &str,
    source: &str,
    zone: Tz,
    route_names: &BTreeMap<String, Vec<String>>,
) -> Result<(Value, bool), io::Error> {
    let document = Html::parse_document(html);
    let tables = Selector::parse("table").unwrap();
    let anchors = Selector::parse("a").unwrap();
    let postings: Vec<_> = document.select(&tables).filter_map(posting).collect();
    let listed: Vec<&str> = document
        .tree
        .root()
        .descendants()
        .filter_map(|node| match node.value() {
            Node::Comment(comment) if MANIFEST.is_match(comment) => Some(&**comment),
            _ => None,
        })
        .collect();
    let mut expected: Vec<&str> = match listed.as_slice() {
        [data] => NUMBER.find_iter(data).map(|id| id.as_str()).collect(),
        _ => Vec::new(),
    };
    expected.sort_unstable();
    let mut found: Vec<&str> = postings.iter().map(|p| p.entry_id.as_str()).collect();
    found.sort_unstable();
    if found.is_empty() || expected != found {
        return Err(io::Error::other("Incomplete or unrecognized advisory list"));
    }
    let base = reqwest::Url::parse(source).map_err(io::Error::other)?;

    let mut partial = false;
    let mut alerts = Vec::new();
    for entry in &postings {
        let tokens = entry
            .routes
            .select(&anchors)
            .map(|link| {
                link.value()
                    .attr("href")
                    .and_then(|href| ROUTE.captures(href))
                    .map(|m| m[1].to_lowercase())
                    .ok_or_else(|| io::Error::other("Unreadable posting route"))
            })
            .collect::<Result<Vec<_>, _>>()?;
        if tokens.is_empty() && !collapse(&text_without_captions(entry.routes)).is_empty() {
            return Err(io::Error::other("Unreadable posting route list"));
        }
        let mut routes = BTreeSet::new();
        for token in &tokens {
            let mut mapped = false;
            for (id, aliases) in route_names {
                if aliases.iter().any(|alias| alias.to_lowercase() == *token) {
                    routes.insert(id.clone());
                    mapped = true;
                }
            }
            partial |= !mapped;
        }
        // An unread route list must never widen a notice to the whole network.
        if !tokens.is_empty() && routes.is_empty() {
            continue;
        }

        let title = collapse(&element_text(entry.title));
        if title.is_empty() {
            return Err(io::Error::other("Untitled posting"));
        }
        let blocks: Vec<_> = child_elements(entry.detail, "div").collect();
        let dated = blocks
            .iter()
            .copied()
            .find(|block| block.select(&anchors).any(|a| entry_id(a).is_some()))
            .ok_or_else(|| io::Error::other("Missing posting date block"))?;
        let labelled = blocks
            .iter()
            .copied()
            .find(|block| block.id() != dated.id() && child_elements(*block, "b").next().is_some());
        let category = labelled
            .map(|block| collapse(&element_text(block)))
            .unwrap_or_default();
        let body = collapse(
            &entry
                .detail
                .children()
                .filter(|node| {
                    node.id() != entry.title.id()
                        && node.id() != dated.id()
                        && labelled.is_none_or(|block| node.id() != block.id())
                })
                .map(|node| text_of!(node))
                .collect::<String>(),
        );
        let caption: String = dated
            .children()
            .take_while(|node| !matches!(node.value(), Node::Element(e) if e.name() == "br"))
            .map(|node| text_of!(node))
            .collect();
        let window = period(&collapse(&caption), zone);
        partial |= window.is_none();
        let (start, end) = window.unwrap_or((0, None));
        let href = entry.title.value().attr("href").unwrap_or_default();
        let link = base.join(href).map_err(io::Error::other)?;
        let more = format!("More information: {link}");
        let description = [category.as_str(), body.as_str(), more.as_str()]
            .into_iter()
            .filter(|line| !line.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        let mut alert = json!({
            "id": format!("{source}#{}", entry.entry_id),
            "title": title,
            "description": description,
            "routes": routes,
            "start_time": rfc3339(start).ok_or_else(|| io::Error::other("Invalid posting start"))?,
        });
        if let Some(end) = end.and_then(rfc3339) {
            alert["end_time"] = json!(end);
        }
        if !category.is_empty() {
            alert["category"] = json!(category);
        }
        alerts.push(alert);
    }
    Ok((json!(alerts), partial))
}

pub async fn scrape(
    client: &crate::upstream::Client,
    url: &str,
    zone: Tz,
    route_names: &BTreeMap<String, Vec<String>>,
) -> Result<ScrapeOutcome, Box<dyn Error + Send + Sync>> {
    let html = String::from_utf8(client.download(url, 8 * 1024 * 1024).await?.to_vec())?;
    let (data, partial) =
        decode(&html, url, zone, route_names).map_err(|_| crate::upstream::Failure::Decode)?;
    Ok(ScrapeOutcome {
        bytes: Bytes::from(serde_json::to_vec(&data)?),
        partial,
        content_type: "application/json",
    })
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    #[test]
    fn test_matches_the_shared_calendar_posting_contract() {
        let contract: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/calendar-posting-advisories/contract.json"
        ))
        .unwrap();
        let zone = contract["timeZone"].as_str().unwrap().parse().unwrap();
        for entry in contract["cases"].as_array().unwrap() {
            let names =
                serde_json::from_value(entry.get("routeNames").cloned().unwrap_or(json!({})))
                    .unwrap();
            let result = super::decode(
                entry["html"].as_str().unwrap(),
                "https://example.test/alerts",
                zone,
                &names,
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
                    let mut wire = json!({
                        "id": notice["id"],
                        "title": notice["title"],
                        "description": notice["description"],
                        "category": notice["category"],
                        "routes": notice["routeIds"],
                        "start_time": super::rfc3339(notice["startsAt"].as_i64().unwrap()).unwrap()
                    });
                    if let Some(end) = notice["endsAt"].as_i64() {
                        wire["end_time"] = json!(super::rfc3339(end).unwrap());
                    }
                    wire
                })
                .collect();
            assert_eq!(alerts, json!(expected), "{}", entry["name"]);
            assert_eq!(partial, entry["partial"] == true, "{}", entry["name"]);
        }
    }
}
