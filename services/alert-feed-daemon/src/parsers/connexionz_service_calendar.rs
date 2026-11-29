//! Reads the amendment and alert tables of a Connexionz `ServiceCalendar.aspx` page.
//! Twin of `connexionzServiceCalendarParser.ts`.
use super::service_notice_wording::{
    STOP_NOTICE_CATEGORY, amendment_clauses, is_closed_document, is_stop_only_notice,
};
use super::strip_html::strip_html;
use crate::{agencies::ScrapeOutcome, util::zone::Zone};
use bytes::Bytes;
use chrono::{DateTime, Duration, NaiveDate, SecondsFormat, TimeZone};
use regex::Regex;
use scraper::{ElementRef, Html, Selector};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    error::Error,
    io,
    sync::LazyLock,
};

const AMENDMENT_CATEGORY: &str = "Service amendment";
/// Dates are month first, as the published United States boards write them.
const DATE: &str = "([0-9]{1,2}/[0-9]{1,2}/[0-9]{4})";
const RANGE_JOIN: &str = r"\s*(?:-|–|to|until|through)\s*";

static AMENDMENT_DATES: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?i)^(?:[a-z]+,?\s+)?{DATE}(?:{RANGE_JOIN}(?:[a-z]+,?\s+)?{DATE})?$"
    ))
    .unwrap()
});
static EFFECTIVE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?i)^effective\s+(?:(immediately|until further notice)|(?:until|through|to)\s+{DATE}|(?:from\s+)?{DATE}(?:\s+until further notice|{RANGE_JOIN}{DATE})?)\s*(?:[:.].*)?$"
    ))
    .unwrap()
});
static EFFECTIVE_LINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^effective\b").unwrap());
static TABLE_OPEN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)<table\b").unwrap());
static TABLE_CLOSE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)</table\s*>").unwrap());
/// The page script's "new" marker wraps an icon inside italics; it is not notice wording.
static NEW_MARKER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)<i\b[^>]*>[^<]*<img\b[^>]*>[^<]*</i>").unwrap());
static ALL_ROUTES: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(?:all|all routes|system ?wide)$").unwrap());
/// An exclusion names the routes a notice spares, so it never narrows scope to them.
static EXCLUSION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:except(?:ing)?|excluding|other than|with the exception of|but not)\b")
        .unwrap()
});
/// In amendment prose, exclusion wording counts only when routes follow it.
static ROUTE_EXCLUSION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:except(?:ing)?|excluding|other than|with the exception of|but not)\s+(?:(?:for|on|of|the|all|bus)\s+){0,3}(?:routes?\s*[0-9]|[0-9]{1,3}[a-z]{0,2}(?:$|\s*[,&;.)]|\s+and\b))")
        .unwrap()
});
static DISRUPTION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\bno\s+(?:[a-z0-9&,-]+\s+){0,5}?(?:service|bus(?:es)?|routes?)\b|\b(?:cancell?[a-z]*|clos(?:ed|ures?|ing)|suspen[a-z]+|discontinu[a-z]+|detour[a-z]*|re-?rout[a-z]+|delay[a-z]*|unavailable)\b|\b(?:not|won['’]t)\s+(?:be\s+)?(?:operat|run|serv|stop)[a-z]*")
        .unwrap()
});
static NAMED_ROUTES: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\broutes?\s+([0-9]{1,3}[a-z]{0,2}(?:\s*(?:,|&|/|\band\b)\s*[0-9]{1,3}[a-z]{0,2}\b)*)\b")
        .unwrap()
});
static ROUTE_SPLIT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\s*(?:,|&|/|\n|\band\b)\s*").unwrap());
static ROUTE_PREFIX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^routes?\s+").unwrap());

fn failure(message: &str) -> io::Error {
    io::Error::other(message.to_owned())
}

fn collapse(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn plain(element: ElementRef<'_>) -> String {
    collapse(&strip_html(&element.html()))
}

fn select<'a>(element: ElementRef<'a>, selector: &str) -> Vec<ElementRef<'a>> {
    element
        .select(&Selector::parse(selector).unwrap())
        .collect()
}

/// A table is read only when its rows, or the publisher's empty marker, account for it.
fn table_rows<'a>(
    document: &'a Html,
    class_name: &str,
    headings: [&str; 2],
    empty_marker: &str,
) -> Result<Vec<Vec<ElementRef<'a>>>, io::Error> {
    let tables = select(document.root_element(), &format!("table.{class_name}"));
    let [table] = tables.as_slice() else {
        return Err(failure("Missing service calendar table"));
    };
    let header: Vec<String> = select(*table, "th").into_iter().map(plain).collect();
    if header != headings {
        return Err(failure("Unrecognized service calendar columns"));
    }
    let footers = select(*table, "tfoot");
    let footer_rows: Vec<_> = footers
        .iter()
        .flat_map(|footer| select(*footer, "tr"))
        .map(|row| row.id())
        .collect();
    let rows: Vec<Vec<ElementRef<'a>>> = select(*table, "tr")
        .into_iter()
        .filter(|row| !footer_rows.contains(&row.id()))
        .map(|row| {
            row.children()
                .filter_map(ElementRef::wrap)
                .filter(|cell| cell.value().name() == "td")
                .collect::<Vec<_>>()
        })
        .filter(|cells| !cells.is_empty())
        .collect();
    let footer = footers.into_iter().map(plain).collect::<Vec<_>>().join(" ");
    let footer = footer.trim();
    let accounted = if rows.is_empty() {
        let footer = footer.to_lowercase();
        footer.strip_suffix('.').unwrap_or(&footer) == empty_marker
    } else {
        footer.is_empty()
    };
    if !accounted {
        return Err(failure("Unrecognized service calendar board"));
    }
    if rows.iter().any(|row| row.len() != 2) {
        return Err(failure("Incomplete service calendar row"));
    }
    Ok(rows)
}

/// Local midnight opening the stated day, or closing it when `after` is set.
fn day(value: &str, zone: Zone, after: bool) -> Option<i64> {
    let mut parts = value.split('/').map(|part| part.parse::<u32>().ok());
    let (month, date, year) = (parts.next()??, parts.next()??, parts.next()??);
    let mut parsed = NaiveDate::from_ymd_opt(i32::try_from(year).ok()?, month, date)?;
    if after {
        parsed = parsed.checked_add_signed(Duration::days(1))?;
    }
    zone.from_local_datetime(&parsed.and_hms_opt(0, 0, 0)?)
        .earliest()
        .map(|date| date.timestamp_millis())
}

type Window = (i64, Option<i64>);

fn period(start: Option<&str>, end: Option<&str>, zone: Zone) -> Option<Window> {
    let starts_at = match start {
        Some(value) => day(value, zone, false)?,
        None => 0,
    };
    let Some(end) = end else {
        return Some((starts_at, None));
    };
    let ends_at = day(end, zone, true)?;
    (ends_at > starts_at).then_some((starts_at, Some(ends_at)))
}

fn route_ids(label: &str, route_names: &BTreeMap<String, Vec<String>>) -> Vec<String> {
    if ALL_ROUTES.is_match(&collapse(label)) || EXCLUSION.is_match(label) {
        return Vec::new();
    }
    let mut ids = BTreeSet::new();
    for token in ROUTE_SPLIT.split(label) {
        let token = ROUTE_PREFIX.replace(token, "");
        let token = token.trim();
        if token.is_empty() {
            continue;
        }
        let lower = token.to_lowercase();
        let mapped: Vec<_> = route_names
            .iter()
            .filter(|(_, aliases)| aliases.iter().any(|alias| alias.to_lowercase() == lower))
            .map(|(id, _)| id.clone())
            .collect();
        // An undeclared label keeps its published scope rather than turning systemwide.
        if mapped.is_empty() {
            ids.insert(token.to_owned());
        } else {
            ids.extend(mapped);
        }
    }
    ids.into_iter().collect()
}

/// The routes named where an amendment states its disruption; otherwise systemwide.
fn amendment_route_ids(service: &str, route_names: &BTreeMap<String, Vec<String>>) -> Vec<String> {
    let clauses = amendment_clauses(service);
    let disrupted: Vec<&String> = clauses
        .iter()
        .filter(|clause| DISRUPTION.is_match(clause))
        .collect();
    let stated = if disrupted.is_empty() {
        clauses.iter().collect()
    } else {
        disrupted
    };
    if stated.iter().any(|clause| ROUTE_EXCLUSION.is_match(clause)) {
        return Vec::new();
    }
    let labels: Vec<&str> = stated
        .iter()
        .flat_map(|clause| NAMED_ROUTES.captures_iter(clause))
        .filter_map(|found| found.get(1).map(|m| m.as_str()))
        .collect();
    if labels.is_empty() {
        Vec::new()
    } else {
        route_ids(&labels.join(", "), route_names)
    }
}

fn mark_stop_notice(alert: &mut Value) {
    alert["category"] = json!(STOP_NOTICE_CATEGORY);
    alert["stopScoped"] = json!(true);
}

fn rfc3339(millis: i64) -> Result<String, io::Error> {
    DateTime::from_timestamp_millis(millis)
        .map(|date| date.to_rfc3339_opts(SecondsFormat::Secs, true))
        .ok_or_else(|| failure("Unrepresentable notice time"))
}

/// Returns the notices and whether an unreadable date left the read incomplete.
pub fn decode(
    html: &str,
    source: &str,
    zone: Zone,
    route_names: &BTreeMap<String, Vec<String>>,
) -> Result<(Value, bool), io::Error> {
    if !is_closed_document(html)
        || TABLE_OPEN.find_iter(html).count() != TABLE_CLOSE.find_iter(html).count()
    {
        return Err(failure("Truncated service calendar"));
    }
    let document = Html::parse_document(html);
    let amendments = table_rows(
        &document,
        "tableAmendment",
        ["Date", "Service"],
        "no service amendments at present",
    )?;
    let notices = table_rows(
        &document,
        "tableAlert",
        ["Routes", "Detail"],
        "no service alerts at present",
    )?;
    let mut alerts = Vec::new();
    let mut seen: BTreeMap<String, usize> = BTreeMap::new();
    let mut partial = false;
    let mut add = |key: String, window: Window, mut alert: Value| -> Result<(), io::Error> {
        let count = seen.entry(key.clone()).or_default();
        *count += 1;
        let suffix = if *count > 1 {
            format!(":{count}")
        } else {
            String::new()
        };
        alert["id"] = json!(format!("{source}#{key}{suffix}"));
        alert["start_time"] = json!(rfc3339(window.0)?);
        if let Some(end) = window.1 {
            alert["expires_at"] = json!(rfc3339(end)?);
        }
        alerts.push(alert);
        Ok(())
    };

    for row in amendments {
        let date = plain(row[0]);
        let service = plain(row[1]);
        if date.is_empty() || service.is_empty() {
            return Err(failure("Incomplete service amendment row"));
        }
        let window = AMENDMENT_DATES.captures(&date).and_then(|dates| {
            let start = dates.get(1).map(|m| m.as_str());
            let end = dates.get(2).map(|m| m.as_str()).or(start);
            period(start, end, zone)
        });
        partial |= window.is_none();
        let mut alert = json!({
            "title": format!("{service} ({date})"),
            "description": format!("{AMENDMENT_CATEGORY} for {date}: {service}"),
            "category": AMENDMENT_CATEGORY,
            "routes": amendment_route_ids(&service, route_names),
        });
        if is_stop_only_notice(&service) {
            mark_stop_notice(&mut alert);
        }
        add(
            format!("amendment:{date}:{service}"),
            window.unwrap_or((0, None)),
            alert,
        )?;
    }

    for row in notices {
        let label = strip_html(&row[0].html()).trim().to_owned();
        let detail = row[1].html();
        let detail = strip_html(&NEW_MARKER.replace_all(&detail, ""));
        let lines: Vec<&str> = detail
            .split('\n')
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .collect();
        let headline = select(row[1], "b")
            .into_iter()
            .next()
            .map(plain)
            .unwrap_or_default();
        let title = if !headline.is_empty() && !EFFECTIVE_LINE.is_match(&headline) {
            headline
        } else {
            lines
                .iter()
                .find(|line| !EFFECTIVE_LINE.is_match(line))
                .or_else(|| lines.first())
                .map(|line| (*line).to_owned())
                .ok_or_else(|| failure("Incomplete service alert row"))?
        };
        let title_line = lines.iter().position(|line| *line == title);
        let published = collapse(&label);
        let mut body: Vec<String> = lines
            .iter()
            .enumerate()
            .filter(|(index, _)| Some(*index) != title_line)
            .map(|(_, line)| (*line).to_owned())
            .collect();
        // The spared routes appear only in the route cell, so keep that wording visible.
        if EXCLUSION.is_match(&published) {
            body.insert(0, format!("Routes: {published}"));
        }
        let description = body.join("\n");
        let window = match lines.iter().find(|line| EFFECTIVE_LINE.is_match(line)) {
            None => Some((0, None)),
            Some(line) => EFFECTIVE.captures(line).and_then(|found| {
                let group = |index: usize| found.get(index).map(|m| m.as_str());
                if group(1).is_some() {
                    Some((0, None))
                } else {
                    period(group(3), group(2).or_else(|| group(4)), zone)
                }
            }),
        };
        partial |= window.is_none();
        let mut alert = json!({"title": title, "routes": route_ids(&label, route_names)});
        if !description.is_empty() {
            alert["description"] = json!(description);
        }
        if is_stop_only_notice(&format!("{title}\n{description}")) {
            mark_stop_notice(&mut alert);
        }
        add(
            format!("alert:{published}:{title}"),
            window.unwrap_or((0, None)),
            alert,
        )?;
    }
    Ok((Value::Array(alerts), partial))
}

pub async fn scrape(
    client: &crate::upstream::Client,
    url: &str,
    zone: Zone,
    route_names: &BTreeMap<String, Vec<String>>,
) -> Result<ScrapeOutcome, Box<dyn Error + Send + Sync>> {
    let html = client
        .get(url)
        .send()
        .await?
        .error_for_status()?
        .text()
        .await?;
    let (document, partial) =
        decode(&html, url, zone, route_names).map_err(|_| crate::upstream::Failure::Decode)?;
    Ok(ScrapeOutcome {
        bytes: Bytes::from(serde_json::to_vec(&document)?),
        partial,
        content_type: "application/json",
    })
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    /// The wire form of a Core notice.
    fn wire(notices: &Value) -> Value {
        let alerts = notices.as_array().unwrap().iter().map(|notice| {
            let time = |value: &Value| super::rfc3339(value.as_i64().unwrap()).unwrap();
            let mut alert = json!({
                "id": notice["id"],
                "title": notice["title"],
                "routes": notice["routeIds"],
                "start_time": time(&notice["startsAt"]),
            });
            for key in ["description", "category", "stopScoped"] {
                if let Some(value) = notice.get(key) {
                    alert[key] = value.clone();
                }
            }
            if let Some(end) = notice.get("endsAt") {
                alert["expires_at"] = json!(time(end));
            }
            alert
        });
        Value::Array(alerts.collect())
    }

    #[test]
    fn test_matches_the_shared_service_calendar_contract() {
        let contract: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/connexionz-service-calendar/contract.json"
        ))
        .unwrap();
        let names = serde_json::from_value(contract["routeNames"].clone()).unwrap();
        let zone = contract["timeZone"].as_str().unwrap().parse().unwrap();
        for entry in contract["cases"].as_array().unwrap() {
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
            assert_eq!(alerts, wire(&entry["notices"]), "{}", entry["name"]);
            assert_eq!(partial, entry["partial"] == true, "{}", entry["name"]);
        }
    }
}
