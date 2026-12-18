//! Twin of the Core WordPress `service-change` normalizer. Serves Core's generic notices.
use super::strip_html::{is_js_space, strip_html};
use crate::agencies::ScrapeOutcome;
use crate::util::zone::Zone;
use bytes::Bytes;
use chrono::{DateTime, Duration, NaiveDate, SecondsFormat, TimeZone};
use regex::Regex;
use serde_json::{Map, Value, json};
use std::{error::Error, io, sync::LazyLock};

const CATEGORY: &str = "wordpress-service-changes";
/// WordPress returns ten posts unless the request asks for more.
const DEFAULT_PAGE_SIZE: usize = 10;

fn pattern(source: &str) -> Regex {
    Regex::new(source).expect("valid pattern")
}

/// A title that is nothing but a route label, the only one that bounds a notice.
static ROUTE_TITLE: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"(?i)^routes?\s+([0-9]+[a-z]?(?:\s*(?:,|&|and)\s*[0-9]+[a-z]?)*)$"));
static ROUTE_MENTION: LazyLock<Regex> = LazyLock::new(|| {
    pattern(r"(?i)(?-u:\b)routes?\s+([0-9]+[a-z]?(?:\s*(?:,|&|and)\s*[0-9]+[a-z]?)*)(?-u:\b)")
});
static EVERY_ROUTE: LazyLock<Regex> = LazyLock::new(|| {
    pattern(
        r"(?i)(?-u:\b)(?:all|every|any)\s+(?:(?-u:\w)+\s+){0,2}(?:routes|service)(?-u:\b)|(?-u:\b)system[\s-]?wide(?-u:\b)",
    )
});
static ROUTE_SEPARATOR: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"(?i)\s*(?:,|&|(?-u:\b)and(?-u:\b))\s*"));
static DAY: LazyLock<Regex> = LazyLock::new(|| pattern(r"^(20[0-9]{2})([0-9]{2})([0-9]{2})$"));

fn invalid() -> io::Error {
    io::Error::other("Invalid service changes")
}

fn object<'a>(value: &'a Value, key: &str) -> Result<&'a Map<String, Value>, io::Error> {
    value
        .get(key)
        .and_then(Value::as_object)
        .ok_or_else(invalid)
}

fn string<'a>(record: &'a Map<String, Value>, key: &str) -> Result<&'a str, io::Error> {
    record.get(key).and_then(Value::as_str).ok_or_else(invalid)
}

fn optional<'a>(record: &'a Map<String, Value>, key: &str) -> Result<&'a str, io::Error> {
    match record.get(key) {
        None | Some(Value::Null) => Ok(""),
        Some(Value::String(text)) => Ok(text),
        Some(_) => Err(invalid()),
    }
}

/// The first instant of a `YYYYMMDD` day, or of the day after it. `None` for a
/// blank or unreadable value, which leaves that bound open.
fn day_boundary(value: &str, zone: Zone, day_after: bool) -> Option<i64> {
    let found = DAY.captures(value.trim_matches(is_js_space))?;
    let mut date = NaiveDate::from_ymd_opt(
        found[1].parse().ok()?,
        found[2].parse().ok()?,
        found[3].parse().ok()?,
    )?;
    if day_after {
        date = date.checked_add_signed(Duration::days(1))?;
    }
    zone.from_local_datetime(&date.and_hms_opt(0, 0, 0)?)
        .earliest()
        .map(|instant| instant.timestamp_millis())
}

fn rfc3339(millis: i64) -> Result<String, io::Error> {
    DateTime::from_timestamp_millis(millis)
        .map(|date| date.to_rfc3339_opts(SecondsFormat::Millis, true))
        .ok_or_else(invalid)
}

fn add_routes(routes: &mut Vec<String>, list: &str) {
    for route in ROUTE_SEPARATOR.split(list) {
        let route = route.to_uppercase();
        if !routes.contains(&route) {
            routes.push(route);
        }
    }
}

/// The routes a post names, or `None` for the whole system.
fn post_routes(title: &str, description: &str) -> Option<Vec<String>> {
    let labelled = ROUTE_TITLE.captures(title)?;
    if EVERY_ROUTE.is_match(description) {
        return None;
    }
    let mut routes = Vec::new();
    add_routes(&mut routes, &labelled[1]);
    for mention in ROUTE_MENTION.captures_iter(description) {
        add_routes(&mut routes, &mention[1]);
    }
    Some(routes)
}

fn page_size(url: &str) -> usize {
    reqwest::Url::parse(url)
        .ok()
        .and_then(|url| {
            url.query_pairs()
                .find(|(key, _)| key == "per_page")
                .map(|(_, value)| value.parse().unwrap_or(0))
        })
        .unwrap_or(DEFAULT_PAGE_SIZE)
}

/// Returns the notices and whether the page was full.
pub fn normalize(payload: &Value, zone: Zone, url: &str) -> Result<(Value, bool), io::Error> {
    let posts = payload.as_array().ok_or_else(invalid)?;
    let mut alerts = Vec::new();
    for post in posts {
        let id = post.get("id").and_then(Value::as_i64).ok_or_else(invalid)?;
        let record = post.as_object().ok_or_else(invalid)?;
        let label = strip_html(string(object(post, "title")?, "rendered")?);
        let label = label.trim_matches(is_js_space);
        let acf = object(post, "acf")?;
        let detail = strip_html(string(acf, "description")?);
        let detail = detail.trim_matches(is_js_space);
        let line = detail.replace('\n', " ");
        let title = [label, line.as_str()]
            .into_iter()
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join(": ");
        if title.is_empty() {
            return Err(invalid());
        }
        let mut start = day_boundary(string(acf, "effective_date")?, zone, false);
        let mut end = day_boundary(optional(acf, "service_change_expiration_date")?, zone, true);
        // Either date of a reversed period may be the typo, so neither bounds the notice.
        if matches!((start, end), (Some(start), Some(end)) if end <= start) {
            (start, end) = (None, None);
        }
        let link = optional(record, "link")?.trim_matches(is_js_space);
        let description = [detail, link]
            .into_iter()
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n");
        let mut alert = json!({
            "id": format!("service-change-{id}"),
            "title": title,
            "category": CATEGORY,
            "stopScoped": false,
        });
        if !description.is_empty() {
            alert["description"] = json!(description);
        }
        if let Some(start) = start {
            alert["start_time"] = json!(rfc3339(start)?);
        }
        if let Some(end) = end {
            alert["expires_at"] = json!(rfc3339(end)?);
        }
        match post_routes(label, detail) {
            Some(routes) => alert["routes"] = json!(routes),
            None => {
                alert["affectsAllRoutes"] = json!(true);
                alert["agencyWide"] = json!(true);
            }
        }
        alerts.push(alert);
    }
    // A full page may have more behind it.
    Ok((Value::Array(alerts), posts.len() >= page_size(url)))
}

/// A full page wraps the list so Core pushes it but sends no all-clear. A stale
/// relay response would hold every source's pushes instead.
fn relay_document(alerts: Value, at_capacity: bool) -> Value {
    if at_capacity {
        json!({"alerts": {"short_term": alerts}, "atCapacity": true})
    } else {
        alerts
    }
}

pub async fn scrape(
    client: &crate::upstream::Client,
    url: &str,
    zone: Zone,
) -> Result<ScrapeOutcome, Box<dyn Error + Send + Sync>> {
    let bytes = client
        .get(url)
        .header("Accept", "application/json")
        .send()
        .await?
        .error_for_status()?
        .bytes()
        .await?;
    // Core's text decoding drops a byte-order mark and replaces invalid UTF-8.
    let text = String::from_utf8_lossy(&bytes);
    let (alerts, at_capacity) =
        serde_json::from_str(text.strip_prefix('\u{feff}').unwrap_or(&text))
            .map_err(io::Error::from)
            .and_then(|payload| normalize(&payload, zone, url))
            .map_err(|_| crate::upstream::Failure::Decode)?;
    Ok(ScrapeOutcome {
        bytes: Bytes::from(serde_json::to_vec(&relay_document(alerts, at_capacity))?),
        partial: false,
        content_type: "application/json",
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::str::FromStr;

    #[test]
    fn matches_the_shared_parity_contract() {
        let contract: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/wordpress-service-changes/contract.json"
        ))
        .expect("contract fixture");
        let fields = |case: &Value| {
            (
                Zone::from_str(case["timeZone"].as_str().expect("zone")).expect("known zone"),
                case["url"].as_str().expect("url").to_owned(),
            )
        };
        for case in contract["valid"].as_array().expect("valid cases") {
            let (zone, url) = fields(case);
            let (alerts, at_capacity) =
                normalize(&case["payload"], zone, &url).expect("normalizes");
            assert_eq!(
                json!({"alerts": alerts, "atCapacity": at_capacity}),
                case["expected"],
                "{}",
                case["name"]
            );
        }
        let relay = &contract["fullPageRelay"];
        assert_eq!(
            relay_document(relay["alerts"].clone(), true),
            relay["document"]
        );
        assert_eq!(
            relay_document(relay["alerts"].clone(), false),
            relay["alerts"]
        );
        for case in contract["invalid"].as_array().expect("invalid cases") {
            let (zone, url) = fields(case);
            assert!(
                normalize(&case["payload"], zone, &url).is_err(),
                "{}",
                case["name"]
            );
        }
    }
}
