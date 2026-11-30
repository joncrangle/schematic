//! Twin of `currentAdvisoryAccordionParser.ts` for advisory accordion boards.
use super::news_flash_notices::{ascii_regex, is_complete, rfc3339};
use super::strip_html::{collapse_line, strip_html};
use crate::agencies::ScrapeOutcome;
use crate::util::zone::Zone;
use bytes::Bytes;
use chrono::{NaiveDate, TimeZone};
use regex::Regex;
use scraper::{ElementRef, Html, Node, Selector};
use serde_json::{Value, json};
use std::{error::Error, io};

const MONTHS: [&str; 12] = [
    "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
];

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
    image: bool,
}

fn flush(sections: &mut Vec<Section>, current: &mut Section) {
    let section = std::mem::take(current);
    if !section.lines.is_empty() || section.image {
        sections.push(section);
    }
}

/// Notices are separated by rules or headings, whichever the editor used.
fn walk(
    node: ElementRef<'_>,
    rule_line: &Regex,
    image: &Selector,
    sections: &mut Vec<Section>,
    current: &mut Section,
) {
    for child in node.children() {
        if let Node::Text(text) = child.value() {
            let text = collapse_line(text);
            if !text.is_empty() {
                current.lines.push(text);
            }
            continue;
        }
        let Some(element) = ElementRef::wrap(child) else {
            continue;
        };
        let name = element.value().name();
        match name {
            "script" | "style" | "template" => continue,
            "div" | "section" | "article" => {
                walk(element, rule_line, image, sections, current);
                continue;
            }
            _ => {}
        }
        let text = plain(element);
        if name == "hr" || rule_line.is_match(&text) {
            flush(sections, current);
            continue;
        }
        let heading = matches!(name, "h1" | "h2" | "h3" | "h4" | "h5" | "h6");
        if heading && !text.is_empty() {
            flush(sections, current);
        }
        if !text.is_empty() {
            current.lines.push(text);
        }
        if name == "img" || element.select(image).next().is_some() {
            current.image = true;
        }
    }
}

/// `Some(Err(()))` is an impossible date; `None` means no full date was stated.
fn effective_date(line: &str, zone: Zone) -> Option<Result<i64, ()>> {
    let found = ascii_regex(
        r"^(?:(?:effective|for immediate release):?~+)?(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day,?~+)?(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?~+([0-9]{1,2})(?:st|nd|rd|th)?,?~+(20[0-9]{2})\b",
    )
    .captures(line)?;
    let name = found[1][..3].to_lowercase();
    let month = MONTHS.iter().position(|month| *month == name)? as u32 + 1;
    let date = NaiveDate::from_ymd_opt(found[3].parse().ok()?, month, found[2].parse().ok()?)
        .and_then(|date| date.and_hms_opt(0, 0, 0))
        .and_then(|local| zone.from_local_datetime(&local).earliest())
        .map(|date| date.timestamp_millis());
    Some(date.ok_or(()))
}

fn routes_named(text: &str) -> Vec<String> {
    let list = ascii_regex(
        r"\broutes?~+((?:[a-z]{1,5})?[0-9]{1,3}[a-z]?\b(?:(?:~*[,&/]~*(?:and~+)?|~+and~+)(?:[a-z]{1,5})?[0-9]{1,3}[a-z]?\b)*)",
    );
    let token = ascii_regex(r"(?:[a-z]{1,5})?[0-9]{1,3}[a-z]?\b");
    let mut routes: Vec<String> = Vec::new();
    for found in list.captures_iter(text) {
        for route in token.find_iter(&found[1]) {
            let route = route.as_str().to_ascii_uppercase();
            if !routes.contains(&route) {
                routes.push(route);
            }
        }
    }
    routes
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
    starts_at: i64,
    routes: Vec<String>,
}

/// Returns the current notices and whether the board is stale, empty, or unreadable.
pub fn decode(
    html: &str,
    source: &str,
    now: i64,
    zone: Zone,
    max_age_minutes: Option<u64>,
) -> Result<(Value, bool), io::Error> {
    if !is_complete(html) {
        return Err(io::Error::other("Truncated advisory page"));
    }
    let document = Html::parse_document(html);
    let selector = |name: &str| Selector::parse(name).unwrap();
    let (board_title, card_selector, header_selector, button, body_selector, image) = (
        selector(".widget-title"),
        selector(".card"),
        selector(".card-header"),
        selector("button"),
        selector(".card-body"),
        selector("img"),
    );
    let advisory = ascii_regex(r"\badvisor(?:y|ies)\b");
    let archive = ascii_regex(r"^(?:completed|archived|past|expired)\b");
    let rule_line = ascii_regex(r"^_{5,}$");
    let mut current_cards = 0;
    let mut partial = false;
    let mut notices: Vec<Notice> = Vec::new();
    for board in within(document.root_element(), &selector(".accordion")) {
        if !within(board, &board_title)
            .into_iter()
            .any(|title| advisory.is_match(&plain(title)))
        {
            continue;
        }
        for card in within(board, &card_selector) {
            let toggle = within(card, &header_selector)
                .first()
                .and_then(|header| within(*header, &button).first().copied());
            let bodies = within(card, &body_selector);
            let (Some(toggle), &[body]) = (toggle, bodies.as_slice()) else {
                return Err(io::Error::other("Unrecognized advisory card"));
            };
            if archive.is_match(&plain(toggle)) {
                continue;
            }
            current_cards += 1;
            let mut sections = Vec::new();
            let mut current = Section::default();
            walk(body, &rule_line, &image, &mut sections, &mut current);
            flush(&mut sections, &mut current);
            for section in sections {
                let Some((title, rest)) = section.lines.split_first() else {
                    partial = true;
                    continue;
                };
                let lowered = title.to_lowercase();
                let lines: Vec<&str> = rest
                    .iter()
                    .filter(|line| line.to_lowercase() != lowered)
                    .map(String::as_str)
                    .collect();
                let date = lines.first().and_then(|line| effective_date(line, zone));
                partial |= matches!(date, Some(Err(())));
                let date = date.and_then(Result::ok);
                if let (Some(date), Some(age)) = (date, max_age_minutes)
                    && now - date > (age as i64).saturating_mul(60_000)
                {
                    partial = true;
                    continue;
                }
                let advisories = format!("[Advisories]({source})");
                let description = lines
                    .iter()
                    .copied()
                    .chain([advisories.as_str()])
                    .collect::<Vec<_>>()
                    .join("\n");
                let base = format!("{source}#{}", slug(title));
                let mut id = base.clone();
                let mut copy = 2;
                let mut duplicate = None;
                while let Some(index) = notices.iter().position(|notice| notice.id == id) {
                    if notices[index].description == description {
                        duplicate = Some(index);
                        break;
                    }
                    id = format!("{base}-{copy}");
                    copy += 1;
                }
                let routes = routes_named(
                    &std::iter::once(title.as_str())
                        .chain(lines.iter().copied())
                        .collect::<Vec<_>>()
                        .join("\n"),
                );
                let notice = Notice {
                    id,
                    title: title.clone(),
                    description,
                    starts_at: date.unwrap_or(0),
                    routes,
                };
                match duplicate {
                    Some(index) => notices[index] = notice,
                    None => notices.push(notice),
                }
            }
        }
    }
    if current_cards == 0 {
        return Err(io::Error::other(
            "No current advisory card; recovery is unconfirmed",
        ));
    }
    partial |= notices.is_empty();
    let alerts: Vec<Value> = notices
        .into_iter()
        .map(|notice| {
            json!({
                "id": notice.id,
                "title": notice.title,
                "description": notice.description,
                "routes": notice.routes,
                "start_time": rfc3339(notice.starts_at),
            })
        })
        .collect();
    Ok((json!(alerts), partial))
}

pub async fn scrape(
    client: &crate::upstream::Client,
    url: &str,
    zone: Zone,
    max_age_minutes: Option<u64>,
) -> Result<ScrapeOutcome, Box<dyn Error + Send + Sync>> {
    let html = String::from_utf8(client.download(url, 8 * 1024 * 1024).await?.to_vec())?;
    let now = chrono::Utc::now().timestamp_millis();
    let (alerts, partial) = decode(&html, url, now, zone, max_age_minutes)
        .map_err(|_| crate::upstream::Failure::Decode)?;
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
    fn test_matches_the_shared_current_advisory_accordion_contract() {
        let contract: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/current-advisory-accordion/contract.json"
        ))
        .unwrap();
        let zone: crate::util::zone::Zone = contract["timeZone"].as_str().unwrap().parse().unwrap();
        for entry in contract["cases"].as_array().unwrap() {
            let result = super::decode(
                entry["html"].as_str().unwrap(),
                contract["source"].as_str().unwrap(),
                contract["now"].as_i64().unwrap(),
                zone,
                contract["maxAgeMinutes"].as_u64(),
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
                    json!({
                        "id": notice["id"],
                        "title": notice["title"],
                        "description": notice["description"],
                        "routes": notice["routeIds"],
                        "start_time": super::rfc3339(notice["startsAt"].as_i64().unwrap()),
                    })
                })
                .collect();
            assert_eq!(alerts, json!(expected), "{}", entry["name"]);
            assert_eq!(partial, entry["partial"] == true, "{}", entry["name"]);
        }
    }
}
