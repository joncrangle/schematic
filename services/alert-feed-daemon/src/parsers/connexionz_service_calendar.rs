//! Reads the amendment and alert tables of a Connexionz `ServiceCalendar.aspx` page.
//! Twin of `connexionzServiceCalendarParser.ts`.
use super::service_notice_wording::{
    SERVICE_LOSS_CATEGORY, STOP_NOTICE_CATEGORY, cell_route_labels, is_closed_document,
    is_route_number, is_stop_only_notice, route_list, states_service_loss,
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

/// Marks every calendar row so interpretation rules can address this source alone.
const CALENDAR_CATEGORY: &str = "Service calendar";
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
static CELL_BREAK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s*[/\n]\s*").unwrap());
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

type RouteNames = BTreeMap<String, Vec<String>>;

fn declared_routes<'a>(label: &str, route_names: &'a RouteNames) -> Vec<&'a String> {
    let lower = label.to_lowercase();
    route_names
        .iter()
        .filter(|(_, aliases)| aliases.iter().any(|alias| alias.to_lowercase() == lower))
        .map(|(id, _)| id)
        .collect()
}

fn is_route(label: &str, route_names: &RouteNames) -> bool {
    is_route_number(label) || !declared_routes(label, route_names).is_empty()
}

fn route_ids(labels: &[&str], route_names: &RouteNames) -> Vec<String> {
    let mut ids = BTreeSet::new();
    for label in labels {
        let declared = declared_routes(label, route_names);
        // An undeclared route number keeps its published scope.
        if declared.is_empty() {
            ids.insert((*label).to_owned());
        } else {
            ids.extend(declared.into_iter().cloned());
        }
    }
    ids.into_iter().collect()
}

/// An alert's route cell scopes it only when every item is a route.
fn route_cell_ids(cell: &str, route_names: &RouteNames) -> Vec<String> {
    let cell = CELL_BREAK.replace_all(cell, ", ");
    let labels: Vec<&str> = route_list(&cell)
        .into_iter()
        .map(|label| {
            ROUTE_PREFIX
                .find(label)
                .map_or(label, |prefix| &label[prefix.end()..])
                .trim()
        })
        .filter(|label| !label.is_empty())
        .collect();
    if labels.iter().all(|label| is_route(label, route_names)) {
        route_ids(&labels, route_names)
    } else {
        Vec::new()
    }
}

fn mark_notice(alert: &mut Value, lines: &[&str], stop_names: &[&str], routes: &str) {
    if is_stop_only_notice(lines, stop_names, routes) {
        alert["category"] = json!(STOP_NOTICE_CATEGORY);
        alert["stopScoped"] = json!(true);
    } else if states_service_loss(&format!("{routes}\n{}", lines.join("\n"))) {
        alert["category"] = json!(SERVICE_LOSS_CATEGORY);
    } else {
        alert["category"] = json!(CALENDAR_CATEGORY);
    }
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
    route_names: &RouteNames,
    stop_names: &BTreeMap<String, Vec<String>>,
) -> Result<(Value, bool), io::Error> {
    let known_stops: Vec<&str> = stop_names.values().flatten().map(String::as_str).collect();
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
            "description": format!("Service amendment for {date}: {service}"),
            "routes": route_ids(
                &cell_route_labels(&service, |label| is_route(label, route_names)),
                route_names,
            ),
        });
        mark_notice(&mut alert, &[&service], &known_stops, "");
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
        let routes = route_cell_ids(&label, route_names);
        // A systemwide notice keeps the route cell's wording visible.
        if routes.is_empty() && !published.is_empty() {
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
        let mut alert = json!({"title": title, "routes": routes});
        if !description.is_empty() {
            alert["description"] = json!(description);
        }
        let wording: Vec<&str> = std::iter::once(title.as_str())
            .chain(lines.iter().copied())
            .collect();
        mark_notice(&mut alert, &wording, &known_stops, &published);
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
    route_names: &RouteNames,
    stop_names: &BTreeMap<String, Vec<String>>,
) -> Result<ScrapeOutcome, Box<dyn Error + Send + Sync>> {
    let html = client
        .get(url)
        .send()
        .await?
        .error_for_status()?
        .text()
        .await?;
    let (document, partial) = decode(&html, url, zone, route_names, stop_names)
        .map_err(|_| crate::upstream::Failure::Decode)?;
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
        let stops = serde_json::from_value(contract["stopNames"].clone()).unwrap();
        let zone = contract["timeZone"].as_str().unwrap().parse().unwrap();
        for entry in contract["cases"].as_array().unwrap() {
            let result = super::decode(
                entry["html"].as_str().unwrap(),
                contract["source"].as_str().unwrap(),
                zone,
                &names,
                &stops,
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
