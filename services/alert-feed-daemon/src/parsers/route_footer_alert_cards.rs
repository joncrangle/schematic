//! Twin of `routeFooterAlertCardsParser.ts` for advisory cards ending in a `Route:` footer.
use super::strip_html::{collapse_line, strip_html};
use crate::agencies::ScrapeOutcome;
use crate::util::zone::Zone;
use bytes::Bytes;
use chrono::{NaiveDate, TimeZone};
use regex::Regex;
use scraper::{ElementRef, Html, Selector};
use serde_json::{Value, json};
use std::{collections::BTreeMap, error::Error, io};

fn plain(element: ElementRef<'_>) -> String {
    collapse_line(&strip_html(&element.html()))
}

/// Template content never renders, so nothing inside one counts as a card part.
fn is_inert(element: &ElementRef<'_>) -> bool {
    element
        .ancestors()
        .filter_map(ElementRef::wrap)
        .any(|ancestor| ancestor.value().name() == "template")
}

fn all<'a>(root: ElementRef<'a>, name: &str) -> Vec<ElementRef<'a>> {
    let selector = Selector::parse(name).unwrap();
    root.select(&selector)
        .filter(|element| !is_inert(element))
        .collect()
}

fn parent(element: ElementRef<'_>) -> Option<ElementRef<'_>> {
    element.parent().and_then(ElementRef::wrap)
}

fn posted(value: &str, zone: Zone) -> Option<i64> {
    let stamp = Regex::new(r"^([A-Za-z]{3})[A-Za-z]*\.?\s+([0-9]{1,2}),\s*([0-9]{4})$").unwrap();
    let m = stamp.captures(value)?;
    let months = [
        "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
    ];
    let word = m[1].to_lowercase();
    let month = months.iter().position(|name| *name == word)? as u32 + 1;
    let local = NaiveDate::from_ymd_opt(m[3].parse().ok()?, month, m[2].parse().ok()?)?
        .and_hms_opt(0, 0, 0)?;
    zone.from_local_datetime(&local)
        .earliest()
        .map(|date| date.timestamp_millis())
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
    key: String,
    title: String,
    description: String,
    starts_at: i64,
    routes: Vec<String>,
}

/// Returns the notices and whether any posting date was unreadable.
pub fn decode(
    html: &str,
    source: &str,
    zone: Zone,
    route_names: &BTreeMap<String, Vec<String>>,
) -> Result<(Value, bool), io::Error> {
    if !Regex::new(r"(?i)</html\s*>").unwrap().is_match(html) {
        return Err(io::Error::other("Truncated advisory page"));
    }
    let document = Html::parse_document(html);
    let root = document.root_element();
    let stamp = Regex::new(r"^[A-Za-z]{3}[A-Za-z]*\.?\s+[0-9]{1,2},\s*[0-9]{4}$").unwrap();
    let footer = Regex::new(r"(?i)^Route:\s*(.*)$").unwrap();
    let separator = Regex::new(r"(?i)\s*(?:,|;|/|&|\band\b)\s*").unwrap();
    let dates: Vec<_> = all(root, "p")
        .into_iter()
        .filter(|paragraph| stamp.is_match(&plain(*paragraph)))
        .collect();
    if dates.is_empty() {
        return Err(io::Error::other(
            "No advisory cards; recovery is unconfirmed",
        ));
    }
    let postings = |node: ElementRef<'_>| -> usize {
        all(node, "p")
            .into_iter()
            .filter(|paragraph| stamp.is_match(&plain(*paragraph)))
            .count()
    };
    let mut partial = false;
    let mut notices: Vec<Notice> = Vec::new();
    let mut taken = Vec::new();
    for date in dates {
        // Climb to the lowest ancestor holding a heading, then widen while the card stays single.
        let mut card = parent(date);
        while let Some(node) = card {
            if !all(node, "h2").is_empty() {
                break;
            }
            card = parent(node);
        }
        let Some(mut card) = card.filter(|node| node.value().name() != "html") else {
            return Err(io::Error::other("Posting date without a card heading"));
        };
        while let Some(up) = parent(card) {
            if matches!(up.value().name(), "body" | "html")
                || all(up, "h2").len() != 1
                || postings(up) != 1
            {
                break;
            }
            card = up;
        }
        if all(card, "h2").len() != 1 || postings(card) != 1 {
            return Err(io::Error::other("Ambiguous advisory card"));
        }
        if taken.contains(&card.id()) {
            return Err(io::Error::other("Advisory card read twice"));
        }
        taken.push(card.id());

        let title = plain(all(card, "h2")[0]);
        let paragraphs: Vec<_> = all(card, "p")
            .into_iter()
            .filter(|paragraph| paragraph.id() != date.id())
            .collect();
        let footers: Vec<_> = paragraphs
            .iter()
            .filter(|paragraph| footer.is_match(&plain(**paragraph)))
            .map(|paragraph| paragraph.id())
            .collect();
        let body = paragraphs
            .iter()
            .filter(|paragraph| !footers.contains(&paragraph.id()))
            .map(|paragraph| plain(*paragraph))
            .filter(|text| !text.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        if title.is_empty() || body.is_empty() {
            return Err(io::Error::other("Incomplete advisory card"));
        }
        let label = paragraphs
            .iter()
            .filter(|paragraph| footers.contains(&paragraph.id()))
            .map(|paragraph| {
                footer
                    .captures(&plain(*paragraph))
                    .map(|m| m[1].trim().to_owned())
                    .unwrap_or_default()
            })
            .collect::<Vec<_>>()
            .join(", ");
        let mut tokens = vec![label.to_lowercase()];
        tokens.extend(separator.split(&label).map(str::to_lowercase));
        tokens.retain(|token| !token.is_empty());
        let routes: Vec<String> = route_names
            .iter()
            .filter(|(_, aliases)| {
                aliases
                    .iter()
                    .any(|alias| tokens.contains(&alias.to_lowercase()))
            })
            .map(|(id, _)| id.clone())
            .collect();
        let starts_at = posted(&plain(date), zone).unwrap_or_else(|| {
            // An unreadable stamp keeps the notice active, but the read is no longer complete.
            partial = true;
            0
        });
        let description = if label.is_empty() {
            body
        } else {
            format!("{body}\nRoute: {label}")
        };
        let key = format!("{starts_at}|{title}|{description}");
        if notices.iter().any(|notice| notice.key == key) {
            continue;
        }
        notices.push(Notice {
            key,
            title,
            description,
            starts_at,
            routes,
        });
    }
    let alerts: Vec<Value> = notices
        .into_iter()
        .map(|notice| {
            json!({
                "id": format!("{source}#{}", identity_hash(&notice.key)),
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
    names: &BTreeMap<String, Vec<String>>,
) -> Result<ScrapeOutcome, Box<dyn Error + Send + Sync>> {
    let html = String::from_utf8(client.download(url, 8 * 1024 * 1024).await?.to_vec())?;
    let (alerts, partial) =
        decode(&html, url, zone, names).map_err(|_| crate::upstream::Failure::Decode)?;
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
    fn test_matches_the_shared_route_footer_alert_cards_contract() {
        let contract: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/route-footer-alert-cards/contract.json"
        ))
        .unwrap();
        let zone: crate::util::zone::Zone = contract["timeZone"].as_str().unwrap().parse().unwrap();
        for entry in contract["cases"].as_array().unwrap() {
            let names =
                serde_json::from_value(entry.get("routeNames").cloned().unwrap_or(json!({})))
                    .unwrap();
            let result = super::decode(
                entry["html"].as_str().unwrap(),
                contract["source"].as_str().unwrap(),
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
