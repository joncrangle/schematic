//! Twin of `routeAlertCardsParser.ts` for route advisory cards with labelled stamps.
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

/// Template content never renders, so neither a card nor a field inside one counts.
fn is_inert(element: &ElementRef<'_>) -> bool {
    element
        .ancestors()
        .filter_map(ElementRef::wrap)
        .any(|ancestor| ancestor.value().name() == "template")
}

fn field(card: ElementRef<'_>, name: &str) -> Result<String, io::Error> {
    let selector = Selector::parse(&format!(".{name}")).unwrap();
    let mut found = card.select(&selector).filter(|element| !is_inert(element));
    let first = found.next();
    if found.next().is_some() {
        return Err(io::Error::other("Ambiguous advisory card field"));
    }
    Ok(first.map(plain).unwrap_or_default())
}

fn instant(value: &str, zone: Zone) -> Option<i64> {
    let stamp = Regex::new(
        r"(?i)^([a-z]{3})[a-z]*\.?\s+([0-9]{1,2}),\s*([0-9]{4})\s+([0-9]{1,2}):([0-9]{2})\s*([ap])m$",
    )
    .unwrap();
    let m = stamp.captures(value)?;
    let months = [
        "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
    ];
    let word = m[1].to_lowercase();
    let month = months.iter().position(|name| *name == word)? as u32 + 1;
    let hour: u32 = m[4].parse().ok()?;
    if !(1..=12).contains(&hour) {
        return None;
    }
    let afternoon = if m[6].eq_ignore_ascii_case("p") {
        12
    } else {
        0
    };
    let local = NaiveDate::from_ymd_opt(m[3].parse().ok()?, month, m[2].parse().ok()?)?
        .and_hms_opt(hour % 12 + afternoon, m[5].parse().ok()?, 0)?;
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
    key: (i64, Option<i64>, String),
    title: String,
    routes: Vec<String>,
}

/// Returns the notices and whether any card was withheld or had an unreadable period.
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
    let card = Selector::parse(".route-alert").unwrap();
    let cards: Vec<_> = document
        .select(&card)
        .filter(|element| !is_inert(element))
        .collect();
    if cards.is_empty() {
        return Err(io::Error::other(
            "No advisory cards; recovery is unconfirmed",
        ));
    }
    let numbered = Regex::new(r"(?i)^Route\s+([0-9A-Z]{1,5})$").unwrap();
    let headline = Regex::new(r"^(.*?[a-z0-9)]{3})\.\s+[A-Z]").unwrap();
    let start_label = Regex::new(r"(?i)^Start:\s*").unwrap();
    let end_label = Regex::new(r"(?i)^End:\s*").unwrap();
    let mut partial = false;
    let mut notices: Vec<Notice> = Vec::new();
    for card in cards {
        let label = field(card, "title")?;
        let body = field(card, "description")?;
        let variant = field(card, "route-variant")?;
        let start = start_label
            .replace(&field(card, "start-date")?, "")
            .into_owned();
        let end = end_label
            .replace(&field(card, "end-date")?, "")
            .into_owned();
        if label.is_empty() || body.is_empty() || start.is_empty() {
            return Err(io::Error::other("Incomplete advisory card"));
        }
        let lower = label.to_lowercase();
        let mut routes: Vec<String> = route_names
            .iter()
            .filter(|(_, aliases)| aliases.iter().any(|alias| alias.to_lowercase() == lower))
            .map(|(id, _)| id.clone())
            .collect();
        if routes.is_empty()
            && let Some(m) = numbered.captures(&label)
        {
            routes.push(m[1].to_uppercase());
        }
        // An unread route label must never let that route look clear.
        if routes.is_empty() {
            partial = true;
            continue;
        }
        let open_ended = end.is_empty() || end.eq_ignore_ascii_case("until further notice");
        let (starts_at, ends_at) = match instant(&start, zone) {
            Some(starts_at) if open_ended => (starts_at, None),
            Some(starts_at) => match instant(&end, zone).filter(|ends_at| *ends_at > starts_at) {
                Some(ends_at) => (starts_at, Some(ends_at)),
                None => {
                    partial = true;
                    (starts_at, None)
                }
            },
            None => {
                partial = true;
                (0, None)
            }
        };
        let description = if variant.is_empty() {
            body.clone()
        } else {
            format!("{variant}\n{body}")
        };
        let key = (starts_at, ends_at, description);
        // One notice repeated under several routes is one rider-facing alert.
        if let Some(existing) = notices.iter_mut().find(|notice| notice.key == key) {
            for route in routes {
                if !existing.routes.contains(&route) {
                    existing.routes.push(route);
                }
            }
            continue;
        }
        let title = headline.captures(&body).map_or_else(
            || body.strip_suffix('.').unwrap_or(&body).to_owned(),
            |m| m[1].to_owned(),
        );
        notices.push(Notice { key, title, routes });
    }
    let alerts: Vec<Value> = notices
        .into_iter()
        .map(|notice| {
            let (starts_at, ends_at, description) = notice.key;
            let closing = ends_at.map(|end| end.to_string()).unwrap_or_default();
            let identity = identity_hash(&format!("{starts_at}|{closing}|{description}"));
            let mut alert = json!({
                "id": format!("{source}#{identity}"),
                "title": notice.title,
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
    fn test_matches_the_shared_route_alert_cards_contract() {
        let contract: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/route-alert-cards/contract.json"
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
