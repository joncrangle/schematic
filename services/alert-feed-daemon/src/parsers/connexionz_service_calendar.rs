//! Reads the amendment and alert tables of a Connexionz `ServiceCalendar.aspx` page.
//! Twin of `connexionzServiceCalendarParser.ts`.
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
/// Anything but punctuation after the period may revise it, so the whole line must match.
static EFFECTIVE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?i)^effective\s+(?:(immediately|until further notice)|(?:until|through|to)\s+{DATE}|(?:from\s+)?{DATE}(?:\s+until further notice|{RANGE_JOIN}{DATE})?)[\p{{P}}\s]*$"
    ))
    .unwrap()
});
static EFFECTIVE_MENTION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(?-u:\b)effective(?-u:\b)").unwrap());
/// Wording that can outlast a stated end; it only ever holds a notice open.
static OUTLASTS_END: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?-u:\b)(?:exten(?:d|s)|continu)|(?-u:\b)until\s+further\s+notice(?-u:\b)")
        .unwrap()
});
static EFFECTIVE_LINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^effective\b").unwrap());
static TABLE_OPEN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)<table\b").unwrap());
static TABLE_CLOSE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)</table\s*>").unwrap());
/// The page script's "new" marker wraps an icon inside italics; it is not notice wording.
static NEW_MARKER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)<i\b[^>]*>[^<]*<img\b[^>]*>[^<]*</i>").unwrap());
/// Service is lost or ended: the notice keeps the category's severe rating. Wide on
/// purpose: a notice read as a detour stops pushing, so anything that may say service
/// stopped, however it is phrased, counts here.
static SERVICE_LOST: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(?-u:\b)(?:no|not|never|without|cannot|unable|unavailable|[a-z]+n['’]t|cancel(?:l?ed|s|ing)?|cancellations?|suspen(?:d|ds|ded|ding|sions?)|clos(?:ed|es|ing|ures?)|(?:will|to|shall)\s+close|out[\s-]+of[\s-]+service|discontinu(?:e|es|ed|ing|ation)|shuts?[\s-]?down|shutting\s+down|halt(?:s|ed|ing)?|terminat(?:e|es|ed|ing|ion)|stopp(?:ed|ing\s+(?:service|running|operat(?:e|es|ed|ing)))|stops?\s+(?:service|running|operat(?:e|es|ed|ing))|(?:ends?|ended|ending)\s+(?:early|service|operations?)|(?:lines?|routes?|buses|service)\s+(?:stops?|ends?|ending|ended)|ceas(?:e|es|ed|ing)|paus(?:e|es|ed|ing)|on\s+hold|interrupt(?:ed|s|ion|ions)?|withdr(?:aw|awn|ew|aws|awal)|abandon(?:ed|s)?|curtail(?:ed|s|ment)?|inoperative|eliminat(?:e|es|ed|ion))(?-u:\b)",
    )
    .unwrap()
});
/// Service still runs, changed: a detour, construction or a closed stop.
static SERVICE_CHANGED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(?-u:\b)(?:detour(?:s|ed)?|re-?rout(?:e|es|ed|ing)|construction|road\s?work|road\s+closures?|stop\s+closures?|closed\s+stops?|stops?\s+(?:(?:is|are)\s+)?(?:closed|out\s+of\s+service|relocated|moved)|nearest\s+(?:available\s+)?stop)(?-u:\b)",
    )
    .unwrap()
});
/// A notice for the whole network keeps its published words over any route it also names.
static WHOLE_NETWORK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(?-u:\b)(?:(?:all|every|any)\s+(?:[a-z'-]+\s+){0,3}(?:routes?|lines?|buses|bus|services?|trips|runs)|system[- ]?wide|network[- ]?wide|city[- ]?wide|(?:entire|whole)\s+(?:[a-z]+\s+)?(?:system|network|fleet|service)|rest\s+of\s+(?:the\s+)?(?:system|network|routes|lines|buses|service)|other\s+(?:routes?|lines?|buses|services?))(?-u:\b)",
    )
    .unwrap()
});
static ROUTE_INTRODUCER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(?-u:\b)(?:routes?|rts?)(?-u:\b)\.?").unwrap());
/// A full stop after the introducer ("Rt. 5") belongs to it, not to a sentence end.
static INTRODUCER_STOP: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(?-u:\b)(rts?|routes?)\.").unwrap());
/// Where one statement ends and the next begins. A route list is masked out first.
const MASK: char = '\u{1}';
static CLAUSE_END: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)[,;:.!?\n–—…]|\s-\s|(?-u:\b)(?:and|but|while|so|though|however|as)(?-u:\b)")
        .unwrap()
});
/// A number or code the agency does not declare, or the start of one: more routes than were read.
static ROUTE_LIKE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[ \t#]*(?:\p{L}{0,3}[0-9]|\p{Lu}(?:[^\p{L}\p{N}]|$))").unwrap());
static ROUTE_FILLER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[ \t]*(?:the|also|both)\s+").unwrap());
static LONE_CAPITAL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\p{Lu}").unwrap());
static LIST_SEPARATOR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)^[ \t]*(?:,|&|/|\+|;|and(?-u:\b)|or(?-u:\b)|plus(?-u:\b)|along\s+with(?-u:\b)|as\s+well\s+as(?-u:\b))(?:[ \t]*(?:,|&|/|\+|and(?-u:\b)|or(?-u:\b)|plus(?-u:\b)))*",
    )
    .unwrap()
});
/// A route token is no route when a time or a full date continues it.
static CLOCK_OR_DATE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:[:.][0-9]|/[0-9]{1,2}/[0-9]|\s*[ap]\.?m(?-u:\b))").unwrap()
});
/// "7-12", "7 to 12" and "7 through 12" name routes this reader cannot enumerate.
static RANGE_MARK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^[ \t]*(?:[-\u{2010}-\u{2015}\u{2212}]|to(?-u:\b)|through(?-u:\b)|thru(?-u:\b))[ \t]*")
        .unwrap()
});
static CLOSED_DOCUMENT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)</html\s*>(?:\s|<!--(?s:.)*?-->)*$").unwrap());

/// The agency's route ids and the published names each may be written as.
pub type RouteNames = BTreeMap<String, Vec<String>>;

struct RouteToken {
    text: String,
    ids: Vec<String>,
    exact: bool,
}

/// Longest first, so "Peak 1" is read before "1". A one-letter token must match its own case.
fn route_tokens(route_names: &RouteNames) -> Vec<RouteToken> {
    let mut found: Vec<RouteToken> = Vec::new();
    for (id, names) in route_names {
        for name in std::iter::once(id).chain(names.iter()) {
            let text = collapse(name);
            if text.is_empty() {
                continue;
            }
            let exact = text.chars().count() == 1 && text.chars().all(char::is_alphabetic);
            let key = if exact { text } else { text.to_lowercase() };
            match found.iter_mut().find(|token| token.text == key) {
                Some(token) => {
                    if !token.ids.contains(id) {
                        token.ids.push(id.clone());
                    }
                }
                None => found.push(RouteToken {
                    text: key,
                    ids: vec![id.clone()],
                    exact,
                }),
            }
        }
    }
    found.sort_by_key(|token| std::cmp::Reverse(token.text.chars().count()));
    found
}

fn continues_as_range(tail: &str) -> bool {
    let Some(mark) = RANGE_MARK.find(tail) else {
        return false;
    };
    let rest = &tail[mark.end()..];
    let digits = rest.chars().take_while(char::is_ascii_digit).count();
    let end = if (1..=3).contains(&digits) {
        digits
    } else if digits == 0 {
        let Some(letter) = LONE_CAPITAL.find(rest) else {
            return false;
        };
        letter.end()
    } else {
        return false;
    };
    let after = &rest[end..];
    !after.chars().next().is_some_and(char::is_alphanumeric) && !CLOCK_OR_DATE.is_match(after)
}

fn route_like(rest: &str) -> bool {
    ROUTE_LIKE.is_match(&ROUTE_FILLER.replace(rest, ""))
}

/// Only an explicit `Route`/`Routes`/`Rt` list names routes, never a bare number in prose.
/// A list this cannot read to its end names none, so the notice stays systemwide.
fn read_route_lists(text: &str, tokens: &[RouteToken]) -> RouteLists {
    let mut ids = BTreeSet::new();
    let mut spans = Vec::new();
    for introducer in ROUTE_INTRODUCER.find_iter(text) {
        let mut position = introducer.end();
        let mut listed = false;
        let mut end = position;
        loop {
            position += text[position..]
                .chars()
                .take_while(|c| matches!(c, ' ' | '\t' | '#' | ':'))
                .count();
            let rest = &text[position..];
            let Some(token) = tokens.iter().find(|candidate| {
                let length = candidate.text.chars().count();
                let head: String = rest.chars().take(length).collect();
                let same = if candidate.exact {
                    head == candidate.text
                } else {
                    head.to_lowercase() == candidate.text
                };
                if !same {
                    return false;
                }
                let after = &rest[head.len()..];
                !after.chars().next().is_some_and(char::is_alphanumeric)
                    && !CLOCK_OR_DATE.is_match(after)
            }) else {
                // A route after a joiner that is not declared leaves the list unread to its end.
                if listed && route_like(rest) {
                    return RouteLists::default();
                }
                break;
            };
            ids.extend(token.ids.iter().cloned());
            position += rest
                .chars()
                .take(token.text.chars().count())
                .map(char::len_utf8)
                .sum::<usize>();
            end = position;
            listed = true;
            let Some(separator) = LIST_SEPARATOR.find(&text[position..]) else {
                let tail = &text[position..];
                if continues_as_range(tail) || route_like(tail) {
                    return RouteLists::default();
                }
                break;
            };
            position += separator.end();
        }
        if listed {
            spans.push((introducer.start(), end));
        }
    }
    RouteLists {
        ids: ids.into_iter().collect(),
        spans,
    }
}

/// Service is lost: a detour or a closed stop beside it does not make the notice a detour.
fn service_lost(text: &str) -> bool {
    SERVICE_LOST.is_match(&SERVICE_CHANGED.replace_all(text, " "))
}

/// A notice narrows to the routes it lists, unless some statement in it says service is
/// lost without touching a list: that statement may concern every route.
fn scoped_route_ids(text: &str, tokens: &[RouteToken]) -> Vec<String> {
    let words = INTRODUCER_STOP.replace_all(text, "$1");
    let RouteLists { ids, spans } = read_route_lists(&words, tokens);
    if ids.is_empty() {
        return ids;
    }
    let mut masked = String::with_capacity(words.len());
    let mut copied = 0;
    for (start, end) in spans {
        masked.push_str(&words[copied..start]);
        masked.extend(std::iter::repeat_n(MASK, end - start));
        copied = end;
    }
    masked.push_str(&words[copied..]);
    let mut from = 0;
    let bounds = CLAUSE_END
        .find_iter(&masked)
        .map(|found| (found.start(), found.end()))
        .chain(std::iter::once((words.len(), words.len())));
    for (end, next) in bounds {
        if service_lost(&words[from..end]) && !masked[from..end].contains(MASK) {
            return Vec::new();
        }
        from = next;
    }
    ids
}

#[derive(Default)]
struct RouteLists {
    ids: Vec<String>,
    /// Where each explicit list sits in the text, as byte offsets.
    spans: Vec<(usize, usize)>,
}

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
    if year < 2000 {
        return None;
    }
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

fn rfc3339(millis: i64) -> Result<String, io::Error> {
    DateTime::from_timestamp_millis(millis)
        .map(|date| date.to_rfc3339_opts(SecondsFormat::Secs, true))
        .ok_or_else(|| failure("Unrepresentable notice time"))
}

/// Returns the notices and whether an unreadable date left the read incomplete.
/// A notice is systemwide unless its wording names routes the agency declares in
/// `route_names` in an explicit route list. No stop is read from free text.
pub fn decode(
    html: &str,
    source: &str,
    zone: Zone,
    route_names: &RouteNames,
) -> Result<(Value, bool), io::Error> {
    let tokens = route_tokens(route_names);
    // A page cut off in transit lacks its closing tag and must not read as complete.
    if !CLOSED_DOCUMENT.is_match(html)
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
    let mut add =
        |key: String, window: Window, mut alert: Value, reads: bool| -> Result<(), io::Error> {
            let count = seen.entry(key.clone()).or_default();
            *count += 1;
            let suffix = if *count > 1 {
                format!(":{count}")
            } else {
                String::new()
            };
            alert["id"] = json!(format!("{source}#{key}{suffix}"));
            // A changed service day on the amendments table is a whole-network matter.
            let text = if reads {
                format!(
                    "{}\n{}",
                    alert["title"].as_str().unwrap_or_default(),
                    alert["description"].as_str().unwrap_or_default()
                )
            } else {
                String::new()
            };
            let routes = if reads && !WHOLE_NETWORK.is_match(&text) {
                scoped_route_ids(&text, &tokens)
            } else {
                Vec::new()
            };
            alert["routes"] = json!(routes);
            if reads && !service_lost(&text) && SERVICE_CHANGED.is_match(&text) {
                alert["effect"] = json!("DETOUR");
            }
            alert["stopScoped"] = json!(false);
            alert["category"] = json!(CALENDAR_CATEGORY);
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
        let window = AMENDMENT_DATES
            .captures(&date)
            .and_then(|dates| {
                let start = dates.get(1).map(|m| m.as_str());
                let end = dates.get(2).map(|m| m.as_str()).or(start);
                period(start, end, zone)
            })
            .filter(|_| !OUTLASTS_END.is_match(&service));
        partial |= window.is_none();
        let alert = json!({
            "title": format!("{service} ({date})"),
            "description": format!("Service amendment for {date}: {service}"),
        });
        add(
            format!("amendment:{date}:{service}"),
            window.unwrap_or((0, None)),
            alert,
            false,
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
        // The route cell stays visible as wording, without scoping the notice.
        if !published.is_empty() {
            body.insert(0, format!("Routes: {published}"));
        }
        let description = body.join("\n");
        let window = match lines.iter().find(|line| EFFECTIVE_LINE.is_match(line)) {
            None => Some((0, None)),
            Some(line) => {
                let wording = lines.join(" ");
                // A second mention may restate the period, so neither one is trusted.
                EFFECTIVE
                    .captures(line)
                    .filter(|_| EFFECTIVE_MENTION.find_iter(&wording).count() == 1)
                    .and_then(|found| {
                        let group = |index: usize| found.get(index).map(|m| m.as_str());
                        if group(1).is_some() {
                            Some((0, None))
                        } else {
                            period(group(3), group(2).or_else(|| group(4)), zone)
                        }
                    })
                    .filter(|window| window.1.is_none() || !OUTLASTS_END.is_match(&wording))
            }
        };
        partial |= window.is_none();
        let mut alert = json!({"title": title});
        if !description.is_empty() {
            alert["description"] = json!(description);
        }
        add(
            format!("alert:{published}:{title}"),
            window.unwrap_or((0, None)),
            alert,
            true,
        )?;
    }
    Ok((Value::Array(alerts), partial))
}

pub async fn scrape(
    client: &crate::upstream::Client,
    url: &str,
    zone: Zone,
    route_names: &RouteNames,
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
                "stopScoped": notice["stopScoped"],
                "start_time": time(&notice["startsAt"]),
            });
            for key in ["description", "category", "effect"] {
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
        let zone = contract["timeZone"].as_str().unwrap().parse().unwrap();
        for entry in contract["cases"].as_array().unwrap() {
            let route_names: super::RouteNames = entry
                .get("routeNames")
                .map(|names| serde_json::from_value(names.clone()).unwrap())
                .unwrap_or_default();
            let result = super::decode(
                entry["html"].as_str().unwrap(),
                contract["source"].as_str().unwrap(),
                zone,
                &route_names,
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
