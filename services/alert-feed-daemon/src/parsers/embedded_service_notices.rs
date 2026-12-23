use super::{heading_notices::PublicationReference, strip_html::strip_html};
use crate::util::zone::Zone;
use chrono::{Datelike, Days, NaiveDate, TimeZone};
use scraper::{ElementRef, Html, Selector};
use serde_json::{Value, json};
use std::{collections::BTreeMap, io};
fn plain(node: ElementRef<'_>) -> String {
    strip_html(&node.html())
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}
fn rx(pattern: &str) -> regex::Regex {
    regex::Regex::new(pattern).unwrap()
}
fn instant(date: NaiveDate, hour: u32, minute: u32, zone: &Zone) -> Result<i64, io::Error> {
    let local = date
        .and_hms_opt(hour, minute, 0)
        .ok_or_else(|| io::Error::other("Invalid notice time"))?;
    zone.from_local_datetime(&local)
        .earliest()
        .map(|v| v.timestamp_millis())
        .ok_or_else(|| io::Error::other("Invalid notice time"))
}
fn iso(value: i64) -> String {
    chrono::DateTime::from_timestamp_millis(value)
        .unwrap()
        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}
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
const DATE: &str = r"(?i)\b(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(20\d{2}))?\b";
const LOSS: &str = r"(?i)\b(?:no (?:[a-z'’-]+ ){0,2}(?:service|buses|transit)|(?:not|won['’]t) (?:be )?(?:running|operating|run|operate|in service)|end service|closed|cancel(?:led|ed|lations?)|suspend(?:ed|sion)?)\b";
/// On a detour post, a closed street or cancelled stop is not a day without service.
const DETOUR_LOSS: &str = r"(?i)\b(?:no (?:[a-z'’-]+ ){0,2}(?:service|buses|transit)|(?:not|won['’]t) (?:be )?(?:running|operating|run|operate|in service)|end service)\b";
const RUNS: &str = r"(?i)\b(?:(?:saturday|sunday|weekday|weekend|holiday|modified|reduced|regular|normal) (?:schedule|service|hours)|service schedule|resum(?:e|es|ing)|return(?:s|ing)?|reopen(?:s|ing)?|will (?:run|operate))\b";
const UNCHANGED: &str = r"(?i)\bno (?:changes?|interruptions?|disruptions?|impacts?|delays?|effects?) (?:to|in|on|for) (?:[a-z'’-]+ ){0,2}service\b";
const NEGATED_RUN: &str = r"(?i)\b(?:saturday|sunday|weekday|weekend|holiday|modified|reduced|regular|normal) (service|schedule|hours) ((?:(?:will|is|are|has|have|been|be) ){0,3}(?:not|cancel|suspend))";
const EARLY_END: &str = r"(?i)end service\b.*?\bat (\d{1,2}):(\d{2})\s*([AP])\.?M";
const WEEKDAY: &str =
    r"(?:(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?\.?,?\s+)?";

fn month_of(name: &str) -> u32 {
    let name = name.to_lowercase();
    MONTHS.iter().position(|m| m.starts_with(&name)).unwrap() as u32 + 1
}

/// The year putting a yearless date nearest its post, which is short-lived.
fn nearest_year(month: u32, day: u32, anchor: i64) -> i32 {
    let year = chrono::DateTime::from_timestamp_millis(anchor)
        .unwrap()
        .year();
    (year - 1..=year + 1)
        .min_by_key(|year| {
            NaiveDate::from_ymd_opt(*year, month, day).map_or(i64::MAX, |date| {
                (date
                    .and_time(chrono::NaiveTime::MIN)
                    .and_utc()
                    .timestamp_millis()
                    - anchor)
                    .abs()
            })
        })
        .unwrap_or(year)
}

/// A widget states only a post's age, "5 days ago".
fn posted_at(age: &str, now: i64) -> Option<i64> {
    let age = rx(r"(?i)^(\d+) (minute|hour|day|week|month)s? ago$").captures(age)?;
    let minutes = match age[2].to_lowercase().as_str() {
        "minute" => 1,
        "hour" => 60,
        "day" => 1440,
        "week" => 10080,
        _ => 43800,
    };
    Some(now - age[1].parse::<i64>().ok()? * minutes * 60000)
}

struct StatedDays {
    index: usize,
    end: usize,
    first: NaiveDate,
    last: NaiveDate,
}

/// Every day a statement names, "December 25, 26 and January 1" and ranges included.
fn stated_days(text: &str, anchor: i64) -> Vec<StatedDays> {
    let joins = rx(&format!(
        r"(?i)^\s*(?:-|–|—|to|through|until|till)\s*{WEEKDAY}$"
    ));
    let bare_day = rx(&format!(
        r"(?i)^\s*(?:,\s*(?:and|&|or)?|and|&|or|-|–|—|to|through)\s*{WEEKDAY}(\d{{1,2}})(?:st|nd|rd|th)?\b"
    ));
    let not_a_day = rx(r"(?i)^(?:[:/%]|\s*(?:[ap]\.?m\b|min|hour|bus|route|trip|stop))");
    let mut found: Vec<StatedDays> = Vec::new();
    let mut add = |index: usize, end: usize, date: Option<NaiveDate>| {
        let Some(date) = date else { return };
        if let Some(previous) = found.last_mut()
            && date >= previous.first
            && joins.is_match(&text[previous.end..index])
        {
            previous.end = end;
            previous.last = date;
        } else {
            found.push(StatedDays {
                index,
                end,
                first: date,
                last: date,
            });
        }
    };
    for date in rx(DATE).captures_iter(text) {
        let whole = date.get(0).unwrap();
        let month = month_of(&date[1]);
        let mut day: u32 = date[2].parse().unwrap();
        let year = date
            .get(3)
            .and_then(|year| year.as_str().parse().ok())
            .unwrap_or_else(|| nearest_year(month, day, anchor));
        let mut end = whole.end();
        add(
            whole.start(),
            end,
            NaiveDate::from_ymd_opt(year, month, day),
        );
        while let Some(bare) = bare_day.captures(&text[end..]) {
            let next: u32 = bare[1].parse().unwrap();
            let length = bare.get(0).unwrap().end();
            if next <= day || not_a_day.is_match(&text[end + length..]) {
                break;
            }
            day = next;
            let index = end + bare.get(1).unwrap().start();
            end += length;
            add(index, end, NaiveDate::from_ymd_opt(year, month, day));
        }
    }
    found
}

/// Sentences and lines, leaving abbreviations and "December 25: no service" whole.
fn statements(message: &str) -> Vec<String> {
    let cuts = rx(r"(?i)[.!?;:]\s+|,?\s+but\s+");
    let date = rx(DATE);
    let abbreviation = rx(
        r"(?i)\b(?:mon|tues?|wed|thu(?:rs?)?|fri|sat|sun|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec|st|dr|ave|rd|blvd)$",
    );
    let meridiem = rx(r"(?i)\b[ap]\.?m$");
    let sentence = rx(r"^(?:No|All|There|Regular|Normal|Buses|Service|We)\b");
    let mut parts = Vec::new();
    for line in message.split('\n') {
        let mut from = 0;
        for cut in cuts.find_iter(line) {
            let before = &line[from..cut.start()];
            let after = &line[cut.end()..];
            let colon = cut.as_str().starts_with(':');
            if colon && date.is_match(before) {
                continue;
            }
            if cut.as_str().starts_with('.')
                && (after.starts_with(|c: char| c.is_ascii_digit())
                    || abbreviation.is_match(before)
                    || (meridiem.is_match(before) && !sentence.is_match(after)))
            {
                continue;
            }
            parts.push(line[from..cut.start() + usize::from(colon)].to_owned());
            from = cut.end();
        }
        parts.push(line[from..].to_owned());
    }
    parts
}

#[derive(Clone, Copy)]
struct Marker {
    index: usize,
    lost: bool,
    clock: Option<(u32, u32)>,
}
type Period = (Option<i64>, Option<i64>);
struct Statement {
    text: String,
    markers: Vec<Marker>,
    days: Vec<StatedDays>,
}

fn read_statement(
    raw: &str,
    loss: &regex::Regex,
    anchor: i64,
    zone: &Zone,
    posted: Option<i64>,
) -> Statement {
    let text = rx(UNCHANGED).replace_all(raw, "regular service");
    let text = rx(NEGATED_RUN).replace_all(&text, "$1 $2").into_owned();
    let early = rx(EARLY_END).captures(&text).map(|c| {
        let afternoon = if c[3].eq_ignore_ascii_case("P") {
            12
        } else {
            0
        };
        let hour = c[1].parse::<u32>().unwrap() % 12 + afternoon;
        (c.get(0).unwrap().start(), (hour, c[2].parse().unwrap()))
    });
    let losses: Vec<_> = loss.find_iter(&text).collect();
    let mut markers: Vec<_> = losses
        .iter()
        .map(|m| Marker {
            index: m.start(),
            lost: true,
            clock: early
                .filter(|(index, _)| *index == m.start())
                .map(|(_, clock)| clock),
        })
        .chain(
            rx(RUNS)
                .find_iter(&text)
                .filter(|run| !losses.iter().any(|l| l.range().contains(&run.start())))
                .map(|run| Marker {
                    index: run.start(),
                    lost: false,
                    clock: None,
                }),
        )
        .collect();
    markers.sort_by_key(|marker| marker.index);
    let mut days = stated_days(&text, anchor);
    if days.is_empty()
        && !losses.is_empty()
        && let Some(posted) = posted
        && let Some(relative) = rx(r"(?i)\b(?:today|tonight|tomorrow)\b").find(&text)
    {
        let later = u64::from(relative.as_str().eq_ignore_ascii_case("tomorrow"));
        let day = chrono::DateTime::from_timestamp_millis(posted)
            .unwrap()
            .with_timezone(zone)
            .date_naive()
            + Days::new(later);
        days.push(StatedDays {
            index: relative.start(),
            end: relative.end(),
            first: day,
            last: day,
        });
    }
    Statement {
        text,
        markers,
        days,
    }
}

fn lose(
    text: &str,
    days: &StatedDays,
    marker: Marker,
    zone: &Zone,
    periods: &mut Vec<Period>,
) -> Result<(), io::Error> {
    let lead = &text[..days.index];
    let single = days.first == days.last;
    let opens = rx(&format!(
        r"(?i)\b(?:starting|beginning|effective|as of|since|from)\s+(?:on\s+)?{WEEKDAY}$"
    ));
    let closes = rx(&format!(r"(?i)\b(?:until|through|till)\s+{WEEKDAY}$"));
    let next = |day: NaiveDate| instant(day + Days::new(1), 0, 0, zone).map(Some);
    let start = |day| instant(day, 0, 0, zone).map(Some);
    if single && marker.clock.is_none() && closes.is_match(lead) {
        periods.push((None, next(days.last)?));
    } else if single && (opens.is_match(lead) || rx(r"(?i)\buntil further notice\b").is_match(text))
    {
        periods.push((start(days.first)?, None));
    } else if let Some((hour, minute)) = marker.clock {
        for day in days.first.iter_days().take_while(|day| *day <= days.last) {
            periods.push((Some(instant(day, hour, minute, zone)?), next(day)?));
        }
    } else {
        periods.push((start(days.first)?, next(days.last)?));
    }
    Ok(())
}

/// The days a post states have no service, or an early end, one period each.
fn lost_periods(
    message: &str,
    anchor: i64,
    zone: &Zone,
    posted: Option<i64>,
) -> Result<Vec<Period>, io::Error> {
    let detour = rx(r"(?i)\b(?:detour|construction)\b").is_match(message);
    let loss = rx(if detour { DETOUR_LOSS } else { LOSS });
    let read: Vec<_> = statements(message)
        .iter()
        .map(|raw| read_statement(raw, &loss, anchor, zone, posted))
        .collect();
    let mut periods = Vec::new();
    for (at, statement) in read.iter().enumerate() {
        let Statement {
            text,
            markers,
            days,
        } = statement;
        if let (Some(first), Some(last)) = (days.first(), days.last()) {
            let leads_with_day = markers.first().is_none_or(|m| m.index >= first.index);
            let ends_with_day = markers.last().is_none_or(|m| m.index <= last.index);
            for named in days {
                let previous = markers.iter().rfind(|m| m.index < named.index);
                let next = markers.iter().find(|m| m.index > named.index);
                let marker = if previous.is_none() || (leads_with_day && !ends_with_day) {
                    next
                } else if next.is_none() || (!leads_with_day && ends_with_day) {
                    previous
                } else {
                    previous.into_iter().chain(next).find(|m| m.lost)
                };
                if let Some(marker) = marker.filter(|m| m.lost) {
                    lose(text, named, *marker, zone, &mut periods)?;
                }
            }
            continue;
        }
        // "No service on:" or a lone "No service" takes its days from the lines beside it.
        let Some(marker) = markers.iter().find(|m| m.lost) else {
            continue;
        };
        let is_day_list = |s: &&Statement| !s.days.is_empty() && s.markers.is_empty();
        let above = at
            .checked_sub(1)
            .and_then(|index| read.get(index))
            .filter(is_day_list)
            .filter(|_| !rx(r"(?i):$|\bfollowing\b").is_match(text));
        let beside: Vec<_> = match above {
            Some(above) => vec![above],
            None => read[at + 1..].iter().take_while(is_day_list).collect(),
        };
        for list in beside {
            for named in &list.days {
                lose(&list.text, named, *marker, zone, &mut periods)?;
            }
        }
    }
    Ok(periods)
}

pub fn decode(
    html: &str,
    source: &str,
    routes: &BTreeMap<String, Vec<String>>,
    zone: &Zone,
    now: i64,
    reference: Option<&PublicationReference>,
) -> Result<Option<Value>, io::Error> {
    let doc = Html::parse_document(html);
    let social_selector = Selector::parse(".fts-jal-single-fb-post").unwrap();
    let bulletin_selector = Selector::parse(".list-group-item").unwrap();
    let icon = Selector::parse(".fa-exclamation-triangle").unwrap();
    let social: Vec<_> = doc.select(&social_selector).collect();
    let is_social = !social.is_empty();
    let cards = if is_social {
        social
    } else {
        doc.select(&bulletin_selector)
            .filter(|c| {
                c.select(&icon).next().is_some()
                    && c.prev_siblings()
                        .filter_map(ElementRef::wrap)
                        .flat_map(|n| {
                            n.select(&Selector::parse("h3").unwrap())
                                .map(plain)
                                .collect::<Vec<_>>()
                        })
                        .next()
                        .is_some_and(|t| t.eq_ignore_ascii_case("Service Bulletins"))
            })
            .collect()
    };
    if cards.is_empty() {
        return Ok(None);
    }
    let message_selector = Selector::parse(".fts-jal-fb-message").unwrap();
    let heading_selector = Selector::parse("h1,h2,h3,h4,h5,h6").unwrap();
    let service = rx(
        r"(?i)\b(?:detour|construction|service reductions?|suspend(?:ed|sion)?|cancel(?:led|ed|lations?)?|service schedule|(?:saturday|sunday|holiday|modified) (?:schedule|service|hours))\b",
    );
    let loss = rx(LOSS);
    let age_selector = Selector::parse(".fts-jal-fb-post-time").unwrap();
    let stamp = rx(r"(?i)last updated \d{1,2}/\d{1,2}/\d{4} \d{1,2}:\d{2}:\d{2} [AP]M");
    let publication = rx(r"(?i)last updated (\d{1,2})/(\d{1,2})/(\d{4})");
    let date_re = rx(DATE);
    let clock = rx(EARLY_END);
    let open = rx(r"(?i)\b(?:starting|begin|beginning|until|through)\b");
    let one_day = rx(r"(?i)not be running|end service");
    let restored = rx(r"(?i)\b(?:detour ends|return to regular service|regular service.*resume)\b");
    let clauses = rx(
        r"(?i)\broutes?\s+(\d+[A-Za-z]?(?:-\d+)?(?:(?:\s*,\s*(?:and\s+)?|\s+(?:and|&)\s+|\s*/\s*)\d+[A-Za-z]?(?:-\d+)?)*)",
    );
    let closed = rx(
        r"(?i)\b(?:unable to service|not servic(?:e|ing)|not serv(?:e|ing)|closed)\s+stops?\b[^.!?]*",
    );
    let stop_re = rx(r"\b\d{3,}\b");
    let mut alerts = Vec::new();
    for card in cards {
        let message = if is_social {
            card.select(&message_selector)
                .next()
                .ok_or_else(|| io::Error::other("Incomplete embedded service notice"))?
        } else {
            card
        };
        let heading = card.select(&heading_selector).next();
        let original = plain(message);
        if original.is_empty() || (!is_social && heading.is_none()) {
            return Err(io::Error::other("Incomplete embedded service notice"));
        }
        let mut description = stamp.replace(&original, "").trim().to_owned();
        if is_social && !service.is_match(&description) && !loss.is_match(&description) {
            continue;
        }
        let mut title = if let Some(h) = heading {
            plain(h)
        } else {
            rx(r"[.!?]\s").find(&description).map_or_else(
                || description.clone(),
                |m| description[..m.start() + 1].to_owned(),
            )
        };
        if title.eq_ignore_ascii_case("No weather bulletins") {
            continue;
        }
        if rx(r"(?i)^Heads up[,!]").is_match(&title) {
            let remainder = description[title.len()..].trim();
            if !remainder.is_empty() {
                title = rx(r"[.!?]\s").find(remainder).map_or_else(
                    || remainder.to_owned(),
                    |m| remainder[..m.start() + 1].to_owned(),
                )
            }
        }
        if !is_social {
            description = description[title.len()..].trim().to_owned()
        }
        let full = format!("{title} {description}");
        let updated = publication.captures(&plain(card)).and_then(|c| {
            NaiveDate::from_ymd_opt(c[3].parse().ok()?, c[1].parse().ok()?, c[2].parse().ok()?)
        });
        let posted = card
            .select(&age_selector)
            .next()
            .and_then(|age| posted_at(&plain(age), now));
        let anchor = updated.map_or(posted.unwrap_or(now), |date| {
            date.and_time(chrono::NaiveTime::MIN)
                .and_utc()
                .timestamp_millis()
        });
        let mut start = 0;
        let mut end = None;
        if let Some(d) = date_re.captures(&full)
            && (d.get(3).is_some() || updated.is_some() || reference.is_some())
        {
            let month = month_of(&d[1]);
            let day = d[2].parse().unwrap();
            let year = d
                .get(3)
                .and_then(|v| v.as_str().parse::<i32>().ok())
                .unwrap_or_else(|| nearest_year(month, day, anchor));
            let date = NaiveDate::from_ymd_opt(year, month, day)
                .ok_or_else(|| io::Error::other("Invalid notice date"))?;
            start = instant(date, 0, 0, zone)?;
            if let Some(c) = clock.captures(&full) {
                start = instant(
                    date,
                    c[1].parse::<u32>().unwrap() % 12
                        + if c[3].eq_ignore_ascii_case("P") {
                            12
                        } else {
                            0
                        },
                    c[2].parse().unwrap(),
                    zone,
                )?
            }
            if !open.is_match(&full) || one_day.is_match(&full) {
                end = Some(instant(date.succ_opt().unwrap(), 0, 0, zone)?)
            }
            if restored.is_match(&full) && !rx(r"(?i)end service|not be running").is_match(&full) {
                end = Some(instant(date, 0, 0, zone)?);
                start = 0
            }
        }
        let lost = if is_social {
            lost_periods(&strip_html(&message.html()), anchor, zone, posted)?
        } else {
            Vec::new()
        };
        if !lost.is_empty() {
            start = lost.iter().map(|(s, _)| s.unwrap_or(0)).min().unwrap();
            end = lost
                .iter()
                .map(|(_, e)| *e)
                .collect::<Option<Vec<_>>>()
                .and_then(|ends| ends.into_iter().max());
        }
        let token_pattern = rx(r"\d+[A-Za-z]?(?:-\d+)?");
        let tokens: Vec<String> = clauses
            .captures_iter(&full)
            .flat_map(|c| {
                token_pattern
                    .find_iter(&c[1])
                    .map(|m| m.as_str().to_lowercase())
                    .collect::<Vec<_>>()
            })
            .collect();
        let route_ids: Vec<_> = routes
            .iter()
            .filter(|(_, names)| names.iter().any(|n| tokens.contains(&n.to_lowercase())))
            .map(|(id, _)| id.clone())
            .collect();
        let scope_text = rx(r"(?i)\b(St|Dr|Ave|Rd|Blvd)\.").replace_all(&full, "$1");
        let mut stops: Vec<_> = closed
            .find(&scope_text)
            .map(|c| {
                stop_re
                    .find_iter(c.as_str())
                    .map(|s| s.as_str().to_owned())
                    .collect()
            })
            .unwrap_or_default();
        stops.dedup();
        let targets: Vec<_> = stops
            .iter()
            .flat_map(|stop| {
                if route_ids.is_empty() {
                    vec![json!({"stopId":stop})]
                } else {
                    route_ids
                        .iter()
                        .map(|route| json!({"stopId":stop,"routeId":route}))
                        .collect()
                }
            })
            .collect();
        let mut notice = json!({"id":format!("{source}#{title}"),"title":title,"description":description,"routes":route_ids,"start_time":iso(start)});
        if let Some(end) = end {
            notice["expires_at"] = json!(iso(end))
        }
        // One period per day keeps the served days between them clear.
        if lost.len() > 1 {
            notice["activePeriods"] = lost
                .iter()
                .map(|(start, end)| {
                    let mut period = json!({});
                    if let Some(start) = start {
                        period["start"] = json!(iso(*start));
                    }
                    if let Some(end) = end {
                        period["end"] = json!(iso(*end));
                    }
                    period
                })
                .collect();
        }
        if !targets.is_empty() {
            notice["stops"] = json!(stops);
            notice["targets"] = json!(targets)
        }
        alerts.push(notice);
    }
    Ok(Some(json!(alerts)))
}
