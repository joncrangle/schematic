//! Reads a WordPress post archive and its articles.
//! Twin of `wordpressServiceNewsParser.ts`.
use super::connexionz_service_calendar::rfc3339;
use super::service_notice_wording::{
    STOP_NOTICE_CATEGORY, is_closed_document, is_stop_only_notice,
};
use super::strip_html::strip_html;
use crate::agencies::ScrapeOutcome;
use bytes::Bytes;
use chrono::{DateTime, Datelike, Duration, Months, NaiveDate, TimeZone};
use chrono_tz::Tz;
use regex::Regex;
use scraper::{ElementRef, Html, Selector};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet, HashSet, VecDeque},
    error::Error,
    io,
    sync::LazyLock,
};

const DAY_MS: i64 = 86_400_000;
/// Pages one news read may request, counting the archive pages and followed articles.
const MAX_CRAWL_PAGES: usize = 13;
/// Capitalized or upper case only, so the verb "may" never reads as a month.
const MONTH: &str = "(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept|Sep|Oct|Nov|Dec|JANUARY|FEBRUARY|MARCH|APRIL|MAY|JUNE|JULY|AUGUST|SEPTEMBER|OCTOBER|NOVEMBER|DECEMBER|JAN|FEB|MAR|APR|JUN|JUL|AUG|SEPT|SEP|OCT|NOV|DEC)";
const SUFFIX: &str = "(?:st|nd|rd|th|ST|ND|RD|TH)?";

static ARCHIVE_PAGE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"/page/[0-9]+/?(?:\?|$)|[?&]paged=[0-9]+").unwrap());
/// The archive query that lists posts by their latest update rather than publication.
static UPDATE_ORDER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[?&]orderby=modified(?:&|$)").unwrap());

/// A news archive mixes promotions with advisories; only these words affect service.
static DISRUPTION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:detour(?:s|ed|ing)?|re-?rout(?:e|es|ed|ing)|closures?|closed|suspend(?:s|ed|ing)?|suspensions?|cancell?(?:s|ed|ing|ations?)|delays?|delayed|no(?:\s+(?:bus|transit|weekday|weekend|saturday|sunday|holiday|pasadena|dial-a-ride))*\s+service|(?:not|won't) (?:be )?(?:service|serve|served|serving|operate|operating|run|running|stop|stopping)|temporary stops?|stop relocations?|stops?\s+(?:(?:is|are|was|were|will\s+be|has\s+been|have\s+been)\s+(?:being\s+)?)?(?:temporarily\s+)?(?:moved|moving|relocated)|moved\s+(?:bus\s+)?stops?|(?:service|schedule) (?:changes?|disruptions?|interruptions?|alerts?)|(?:holiday|modified|reduced) (?:service|schedule))\b").unwrap()
});
static MONTH_DAY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!(r"\b{MONTH}\.?\s+([0-9]+){SUFFIX}")).unwrap());
static SECOND_DAY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"^\s*(?:-|–|—|&|and|AND|to|TO|through|THROUGH|thru|THRU)\s*([0-9]+){SUFFIX}"
    ))
    .unwrap()
});
static CLOCK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^:[0-9]").unwrap());
/// After a second number, wording that makes it a time or a count rather than a day.
static NOT_A_DAY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:\s*[ap]\.?m|\s+(?:(?:more|other|bus|temporary)\s+)*(?:stops?|routes?|trips?|buses|minutes?|hours?)\b)").unwrap()
});
static YEAR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^,?\s+(20[0-9]{2})").unwrap());
static NUMERIC_DATE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b([0-9]{1,2})(?:\.([0-9]{1,2})\.|/([0-9]{1,2})/)(20[0-9]{2})").unwrap()
});
static MONTH_END: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"\b(?:[Tt]hrough|THROUGH|[Tt]hru|THRU|[Uu]ntil|UNTIL)\s+(?:(?:the\s+|THE\s+)?(?:end\s+of|END\s+OF)\s+)?{MONTH}\b\.?"
    ))
    .unwrap()
});
static DAY_FOLLOWS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*[0-9]{1,2}(?:[^0-9]|$)").unwrap());
/// A month and day written without a year, where the wording shows it is a date.
static YEARLESS_NUMERIC: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:on|from|through|thru|until|beginning|starting|effective|[a-z]+day,?)\s+(?:1[0-2]|0?[1-9])/(?:3[01]|[12][0-9]|0?[1-9])").unwrap()
});
/// The lead-in of a date that restores service, which the notice does not cover.
static RESUMES: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:\bresum[a-z]*|\breturn[a-z]*\s+to\s+(?:regular|normal))[^.!?\n0-9]{0,40}$")
        .unwrap()
});
/// Resumed disruption, which restores nothing.
static DISRUPTION_RESUMES: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:detours?|closures?|construction|work)\s+(?:will\s+)?resum[a-z]*[^.!?\n0-9]{0,40}$")
        .unwrap()
});
static OPEN_START: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)\b(?:until further notice|beginning|begins?|starting|starts?|effective|as of)\b",
    )
    .unwrap()
});
static OPEN_END: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:until further notice|indefinitely|(?:remainder|rest|duration) of (?:the )?(?:project|construction|work|closure|detour)|until (?:the )?(?:project|construction|work)|(?:through|thru|until) (?:(?:early|mid|late|spring|summer|fall|autumn|winter|completion)|(?:the )?end of (?:the )?(?:project|construction|year|spring|summer|fall|winter)))\b").unwrap()
});
static WHOLE_SPAN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\b(?:remainder|rest|duration) of\b").unwrap());
static STATED_END: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:through|thru|until)\s+(?:[A-Za-z]+day,?\s+)?(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept|Sep|Oct|Nov|Dec)").unwrap()
});
static ROUTE_LEAD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\broutes?\s+").unwrap());
static ROUTE_TOKEN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[0-9]{1,3}[a-z]{0,2}").unwrap());
static ROUTE_JOIN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^\s*(?:,\s*(?:and\s+|&\s*)?|&|/|and\s+)\s*").unwrap());
/// An excluded route proves the notice reaches beyond it, so no route is taken from the text.
static EXCEPTED_ROUTE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\bexcept(?:ing)?(?:\s+for)?\s+(?:the\s+)?(?:routes?|rts?\.?)\s*[0-9]").unwrap()
});

fn failure(message: &str) -> io::Error {
    io::Error::other(message.to_owned())
}

#[derive(Clone, Copy)]
pub struct Options<'a> {
    pub now_ms: i64,
    pub time_zone: Tz,
    /// The declared archive; it and its numbered pages list posts, and every other page is one article.
    pub archive_url: &'a str,
    pub route_names: &'a BTreeMap<String, Vec<String>>,
    /// Posts last updated longer ago than this are not read unless a stated date is current.
    pub max_age_minutes: Option<u64>,
}

pub struct Page {
    pub notices: Vec<Value>,
    pub partial: bool,
    pub page_urls: Vec<String>,
}

struct Post<'a> {
    heading: ElementRef<'a>,
    title: String,
    body: String,
    published: i64,
    updated: i64,
}

/// The timestamp shapes Core accepts: RFC 3339, an offset without a colon, or a date.
fn timestamp(value: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(value)
        .or_else(|_| DateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S%.f%z"))
        .map(|date| date.timestamp_millis())
        .ok()
        .or_else(|| {
            NaiveDate::parse_from_str(value, "%Y-%m-%d")
                .ok()
                .and_then(utc_midnight)
        })
}

fn utc_midnight(date: NaiveDate) -> Option<i64> {
    date.and_hms_opt(0, 0, 0)
        .map(|midnight| midnight.and_utc().timestamp_millis())
}

fn first<'a>(element: ElementRef<'a>, selector: &str) -> Option<ElementRef<'a>> {
    element.select(&Selector::parse(selector).unwrap()).next()
}

fn read_post(article: ElementRef<'_>) -> Result<Post<'_>, io::Error> {
    let incomplete = || failure("Incomplete news post");
    let heading = first(article, ".entry-title").ok_or_else(incomplete)?;
    let content = first(article, ".entry-content").ok_or_else(incomplete)?;
    let time = |element: ElementRef<'_>| element.value().attr("datetime").and_then(timestamp);
    let published = first(article, "time.entry-date")
        .and_then(time)
        .ok_or_else(incomplete)?;
    let updated = match first(article, "time.updated") {
        Some(element) => time(element).ok_or_else(incomplete)?,
        None => published,
    };
    let title = strip_html(&heading.html())
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let body = strip_html(&content.html()).trim().to_owned();
    if title.is_empty() || body.is_empty() {
        return Err(incomplete());
    }
    Ok(Post {
        heading,
        title,
        body,
        published,
        updated,
    })
}

/// A day number that does not run on into a longer number or a clock.
fn day_number(digits: &str, rest: &str) -> Option<u32> {
    (digits.len() <= 2 && !CLOCK.is_match(rest))
        .then(|| digits.parse().ok())
        .flatten()
}

/// The four-digit year written straight after a date.
fn stated_year(rest: &str) -> Option<i32> {
    let year = YEAR.captures(rest)?;
    let runs_on = rest[year.get(0)?.end()..].starts_with(|c: char| c.is_ascii_digit());
    (!runs_on).then(|| year[1].parse().ok()).flatten()
}

fn month_number(name: &str) -> Option<u32> {
    let prefix = name.get(..3)?.to_lowercase();
    [
        "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
    ]
    .iter()
    .position(|month| *month == prefix)
    .map(|index| index as u32 + 1)
}

#[derive(Default)]
struct StatedDates {
    /// Local days the notice covers.
    days: Vec<NaiveDate>,
    /// First day after each month the text runs through.
    month_ends: Vec<NaiveDate>,
    /// Days on which the text says service is restored.
    resumes: Vec<NaiveDate>,
    /// A date the text states cannot be read.
    unread: bool,
}

impl StatedDates {
    fn add(&mut self, text: &str, index: usize, date: Option<NaiveDate>) {
        let Some(date) = date else {
            self.unread = true;
            return;
        };
        let mut from = index.saturating_sub(80);
        while !text.is_char_boundary(from) {
            from -= 1;
        }
        let lead = &text[from..index];
        if RESUMES.is_match(lead) && !DISRUPTION_RESUMES.is_match(lead) {
            self.resumes.push(date);
        } else {
            self.days.push(date);
        }
    }
}

fn stated_dates(text: &str, published: i64, zone: Tz) -> Option<StatedDates> {
    let published_year = DateTime::from_timestamp_millis(published)?
        .with_timezone(&zone)
        .year();
    let mut dates = StatedDates {
        unread: YEARLESS_NUMERIC.find_iter(text).any(|found| {
            !text[found.end()..].starts_with(|c: char| c.is_ascii_digit() || c == '/')
        }),
        ..StatedDates::default()
    };
    // A yearless date long before the posting belongs to the following year.
    let rolled = |date: NaiveDate| {
        i32::from(utc_midnight(date).is_some_and(|time| time < published - 90 * DAY_MS))
    };

    for found in MONTH_DAY.captures_iter(text) {
        let start = found.get(0)?.start();
        let mut end = found.get(0)?.end();
        let month = month_number(&found[1])?;
        let Some(day) = day_number(&found[2], &text[end..]) else {
            continue;
        };
        let mut values = vec![day];
        if let Some(second) = SECOND_DAY.captures(&text[end..]) {
            let after = end + second.get(0)?.end();
            if let Some(value) = day_number(&second[1], &text[after..])
                && value >= day
                && !NOT_A_DAY.is_match(&text[after..])
            {
                values.push(value);
                end = after;
            }
        }
        let stated = stated_year(&text[end..]);
        for value in values {
            let year = stated.unwrap_or_else(|| {
                let overflowing = NaiveDate::from_ymd_opt(published_year, month, 1)
                    .and_then(|date| date.checked_add_signed(Duration::days(i64::from(value) - 1)));
                published_year + overflowing.map_or(0, rolled)
            });
            dates.add(text, start, NaiveDate::from_ymd_opt(year, month, value));
        }
    }
    for found in NUMERIC_DATE.captures_iter(text) {
        let whole = found.get(0)?;
        if text[whole.end()..].starts_with(|c: char| c.is_ascii_digit()) {
            continue;
        }
        let day = found
            .get(2)
            .or_else(|| found.get(3))?
            .as_str()
            .parse()
            .ok()?;
        let date = NaiveDate::from_ymd_opt(found[4].parse().ok()?, found[1].parse().ok()?, day);
        dates.add(text, whole.start(), date);
    }
    for found in MONTH_END.captures_iter(text) {
        let rest = &text[found.get(0)?.end()..];
        if DAY_FOLLOWS.is_match(rest) {
            continue;
        }
        let month = month_number(&found[1])?;
        let after =
            |year: i32| NaiveDate::from_ymd_opt(year, month, 1)?.checked_add_months(Months::new(1));
        let year = stated_year(rest)
            .unwrap_or_else(|| published_year + after(published_year).map_or(0, rolled));
        dates.month_ends.push(after(year)?);
    }
    Some(dates)
}

/// The notice period. An end the text leaves open or unreadable stays open and partial.
fn notice_window(text: &str, published: i64, zone: Tz) -> Result<(i64, Option<i64>), io::Error> {
    let dates =
        stated_dates(text, published, zone).ok_or_else(|| failure("Invalid notice date"))?;
    if dates.unread {
        return Ok((published, None));
    }
    let after_days = dates.days.iter().filter_map(NaiveDate::succ_opt);
    let last_resume = dates.resumes.iter().max().copied();
    let end = if OPEN_END.is_match(text) {
        None
    } else if !dates.month_ends.is_empty() {
        dates.month_ends.iter().copied().chain(after_days).max()
    } else if !dates.days.is_empty() && (!OPEN_START.is_match(text) || STATED_END.is_match(text)) {
        after_days.max()
    } else {
        last_resume
    };
    let mut starts_at = published;
    if let Some(first_day) = dates.days.iter().min() {
        starts_at = local_midnight(*first_day, zone)?;
        // A closure already under way is not postponed by a later date in the same post.
        if WHOLE_SPAN.is_match(text) || (!dates.month_ends.is_empty() && !OPEN_START.is_match(text))
        {
            starts_at = starts_at.min(published);
        }
    }
    let Some(end) = end else {
        return Ok((starts_at, None));
    };
    let ends_at = local_midnight(end, zone)?;
    Ok((starts_at.min(ends_at), Some(ends_at)))
}

fn local_midnight(date: NaiveDate, zone: Tz) -> Result<i64, io::Error> {
    date.and_hms_opt(0, 0, 0)
        .and_then(|midnight| zone.from_local_datetime(&midnight).earliest())
        .map(|date| date.timestamp_millis())
        .ok_or_else(|| failure("Nonexistent notice date"))
}

fn route_ids(text: &str, route_names: &BTreeMap<String, Vec<String>>) -> Vec<String> {
    let mut ids = BTreeSet::new();
    for lead in ROUTE_LEAD.find_iter(text) {
        let mut rest = &text[lead.end()..];
        while let Some(token) = ROUTE_TOKEN.find(rest) {
            let after = &rest[token.end()..];
            if after.starts_with(|c: char| c.is_ascii_alphanumeric() || c == ':') {
                break;
            }
            let lower = token.as_str().to_lowercase();
            let mapped: Vec<_> = route_names
                .iter()
                .filter(|(_, aliases)| aliases.iter().any(|alias| alias.to_lowercase() == lower))
                .map(|(id, _)| id.clone())
                .collect();
            if mapped.is_empty() {
                ids.insert(token.as_str().to_owned());
            } else {
                ids.extend(mapped);
            }
            let Some(join) = ROUTE_JOIN.find(after) else {
                break;
            };
            rest = &after[join.end()..];
        }
    }
    ids.into_iter().collect()
}

/// The archive only selects the posts that name a route or a disruption; each full
/// article is then classified and supplies the notice, so a truncated excerpt never
/// decides its meaning.
pub fn decode(html: &str, source: &str, options: Options<'_>) -> Result<Page, io::Error> {
    let Options {
        now_ms,
        time_zone,
        archive_url,
        route_names,
        max_age_minutes,
    } = options;
    if !is_closed_document(html) {
        return Err(failure("Truncated service page"));
    }
    let document = Html::parse_document(html);
    let posts = document
        .select(&Selector::parse("article.hentry.type-post").unwrap())
        .map(read_post)
        .collect::<Result<Vec<_>, _>>()?;
    let Some(last) = posts.last() else {
        return Err(failure("Missing news posts"));
    };
    let mut page = Page {
        notices: Vec::new(),
        partial: false,
        page_urls: Vec::new(),
    };
    let max_age = max_age_minutes.map(|minutes| minutes as i64 * 60_000);
    let recent = |updated: i64| max_age.is_none_or(|age| updated + age > now_ms);
    let text_of = |post: &Post<'_>| format!("{}\n{}", post.title, post.body);
    let names_route = |text: &str| !route_ids(text, route_names).is_empty();

    let article = match posts.as_slice() {
        [post] if post.heading.value().name() == "h1" => Some(post),
        _ => None,
    };
    // A redirected page of the wrong kind must not read as a board without advisories.
    if article.is_some() == (source == archive_url || ARCHIVE_PAGE.is_match(source)) {
        return Err(failure("Unexpected news page"));
    }
    if let Some(article) = article {
        let text = text_of(article);
        // A followed page naming neither a route nor a disruption is not the listed post.
        if !DISRUPTION.is_match(&text) {
            page.partial = !names_route(&text);
            return Ok(page);
        }
        let (starts_at, ends_at) = notice_window(&text, article.published, time_zone)?;
        page.partial = ends_at.is_none();
        let routes = if EXCEPTED_ROUTE.is_match(&text) {
            Vec::new()
        } else {
            route_ids(&text, route_names)
        };
        let mut notice = json!({
            "id": source,
            "title": article.title,
            "description": article.body,
            "routes": routes,
            "start_time": rfc3339(starts_at)?,
        });
        if let Some(end) = ends_at {
            notice["expires_at"] = json!(rfc3339(end)?);
        }
        if is_stop_only_notice(&text) {
            notice["category"] = json!(STOP_NOTICE_CATEGORY);
            notice["stopScoped"] = json!(true);
        }
        page.notices.push(notice);
        return Ok(page);
    }

    let base = reqwest::Url::parse(source).map_err(io::Error::other)?;
    let link = |element: ElementRef<'_>| -> Result<String, io::Error> {
        let href = element
            .value()
            .attr("href")
            .filter(|href| !href.is_empty())
            .ok_or_else(|| failure("Unreadable news link"))?;
        let url = base.join(href).map_err(io::Error::other)?;
        if url.origin() != base.origin() {
            return Err(failure("Unreadable news link"));
        }
        Ok(url.to_string())
    };
    let mut seen = HashSet::new();
    for post in &posts {
        let anchor =
            first(post.heading, "a").ok_or_else(|| failure("Missing news article link"))?;
        let text = text_of(post);
        if !DISRUPTION.is_match(&text) && !names_route(&text) {
            continue;
        }
        let dates = stated_dates(&text, post.published, time_zone)
            .ok_or_else(|| failure("Invalid notice date"))?;
        let current = dates
            .days
            .iter()
            .filter_map(NaiveDate::succ_opt)
            .chain(dates.month_ends.iter().copied())
            .any(|end| utc_midnight(end).is_some_and(|end| end + DAY_MS > now_ms));
        if recent(post.updated) || current {
            let url = link(anchor)?;
            if seen.insert(url.clone()) {
                page.page_urls.push(url);
            }
        }
    }
    let next = Selector::parse("a.next.page-numbers").unwrap();
    let Some(next) = document.select(&next).next() else {
        return Ok(page);
    };
    // Only an update-ordered archive proves that older pages hold no recently updated post.
    let by_update = UPDATE_ORDER.is_match(archive_url)
        && posts
            .windows(2)
            .all(|pair| pair[1].updated <= pair[0].updated);
    if recent(if by_update {
        last.updated
    } else {
        last.published
    }) {
        let url = link(next)?;
        if seen.insert(url.clone()) {
            page.page_urls.push(url);
        }
    } else if !by_update {
        page.partial = true;
    }
    Ok(page)
}

pub async fn scrape(
    client: &crate::upstream::Client,
    url: &str,
    time_zone: Tz,
    route_names: &BTreeMap<String, Vec<String>>,
    max_age_minutes: Option<u64>,
) -> Result<ScrapeOutcome, Box<dyn Error + Send + Sync>> {
    let options = Options {
        now_ms: chrono::Utc::now().timestamp_millis(),
        time_zone,
        archive_url: url,
        route_names,
        max_age_minutes,
    };
    let fetch = |page: String| async move {
        let html = client
            .get(&page)
            .send()
            .await?
            .error_for_status()?
            .text()
            .await?;
        Ok::<_, Box<dyn Error + Send + Sync>>(
            decode(&html, &page, options).map_err(|_| crate::upstream::Failure::Decode)?,
        )
    };
    // Only the first page can fail the source; a later one leaves the read partial.
    let first_page = fetch(url.to_owned()).await?;
    let mut notices = first_page.notices;
    let mut partial = first_page.partial;
    let mut queue: VecDeque<String> = VecDeque::new();
    let mut queued = HashSet::from([url.to_owned()]);
    let mut enqueue = |queue: &mut VecDeque<String>, urls: Vec<String>| {
        queue.extend(urls.into_iter().filter(|url| queued.insert(url.clone())));
    };
    enqueue(&mut queue, first_page.page_urls);
    let mut read = 1;
    while read < MAX_CRAWL_PAGES {
        let Some(next) = queue.pop_front() else {
            break;
        };
        read += 1;
        match fetch(next).await {
            Ok(page) => {
                notices.extend(page.notices);
                partial |= page.partial;
                enqueue(&mut queue, page.page_urls);
            }
            Err(_) => partial = true,
        }
    }
    partial |= !queue.is_empty();
    Ok(ScrapeOutcome {
        bytes: Bytes::from(serde_json::to_vec(&notices)?),
        partial,
        content_type: "application/json",
    })
}

#[cfg(test)]
mod tests {
    use crate::parsers::connexionz_service_calendar::tests::wire;
    use serde_json::{Value, json};

    #[test]
    fn test_matches_the_shared_service_news_contract() {
        let contract: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/wordpress-service-news/contract.json"
        ))
        .unwrap();
        let route_names = serde_json::from_value(contract["routeNames"].clone()).unwrap();
        let options = super::Options {
            now_ms: contract["now"].as_i64().unwrap(),
            time_zone: contract["timeZone"].as_str().unwrap().parse().unwrap(),
            archive_url: contract["archiveUrl"].as_str().unwrap(),
            route_names: &route_names,
            max_age_minutes: contract["maxAgeMinutes"].as_u64(),
        };
        for entry in contract["cases"].as_array().unwrap() {
            let mut options = options;
            if let Some(url) = entry["archiveUrl"].as_str() {
                options.archive_url = url;
            }
            let result = super::decode(
                entry["html"].as_str().unwrap(),
                entry["url"].as_str().unwrap(),
                options,
            );
            if entry["error"] == true {
                assert!(result.is_err(), "{}", entry["name"]);
                continue;
            }
            let page = result.unwrap();
            assert_eq!(
                Value::Array(page.notices),
                wire(&entry["notices"]),
                "{}",
                entry["name"]
            );
            assert_eq!(page.partial, entry["partial"] == true, "{}", entry["name"]);
            assert_eq!(
                json!(page.page_urls),
                entry["pageUrls"],
                "{}",
                entry["name"]
            );
        }
    }
}
