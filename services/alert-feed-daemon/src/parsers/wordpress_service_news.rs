//! Reads a WordPress post archive and its articles.
//! Twin of `wordpressServiceNewsParser.ts`.
use super::connexionz_service_calendar::rfc3339;
use super::strip_html::strip_html;
use crate::agencies::ScrapeOutcome;
use bytes::Bytes;
use chrono::{DateTime, Datelike, Duration, NaiveDate, TimeZone};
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
/// The same page ceiling as Core's self-hosted crawl.
const MAX_CRAWL_PAGES: usize = 10;

static ARCHIVE_PAGE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"/page/[0-9]+/?$|[?&]paged=[0-9]+").unwrap());

/// A news archive mixes promotions with advisories; only these words affect service.
static DISRUPTION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:detour(?:s|ed|ing)?|re-?rout(?:e|es|ed|ing)|closures?|closed|suspend(?:s|ed|ing)?|suspensions?|cancell?(?:s|ed|ing|ations?)|delays?|delayed|no service|not (?:be )?(?:service|serve|served|serving|operate|operating)|temporary stops?|stop relocations?|(?:service|schedule) (?:changes?|disruptions?|interruptions?|alerts?)|(?:holiday|modified|reduced) (?:service|schedule))\b").unwrap()
});
static MONTH_DAY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept|Sep|Oct|Nov|Dec)\.?\s+([0-9]+)(?:st|nd|rd|th)?").unwrap()
});
static SECOND_DAY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?:-|–|—|&|and|to|through|thru)\s*([0-9]+)(?:st|nd|rd|th)?").unwrap()
});
static MERIDIEM: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*[ap]\.?m").unwrap());
static YEAR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^,?\s+(20[0-9]{2})").unwrap());
static OPEN_START: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)\b(?:until further notice|beginning|begins?|starting|starts?|effective|as of)\b",
    )
    .unwrap()
});
static STATED_END: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:through|thru|until)\s+(?:[A-Za-z]+day,?\s+)?(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept|Sep|Oct|Nov|Dec)").unwrap()
});
static ROUTE_LEAD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\broutes?\s+").unwrap());
static ROUTE_TOKEN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[0-9]{1,3}[a-z]{0,2}").unwrap());
static ROUTE_JOIN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^\s*(?:,\s*(?:and\s+|&\s*)?|&|/|and\s+)\s*").unwrap());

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
    /// Bounds both the archive walk and notices whose wording states no end.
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
}

fn first<'a>(element: ElementRef<'a>, selector: &str) -> Option<ElementRef<'a>> {
    element.select(&Selector::parse(selector).unwrap()).next()
}

fn read_post(article: ElementRef<'_>) -> Result<Post<'_>, io::Error> {
    let incomplete = || failure("Incomplete news post");
    let heading = first(article, ".entry-title").ok_or_else(incomplete)?;
    let content = first(article, ".entry-content").ok_or_else(incomplete)?;
    let published = first(article, "time.entry-date")
        .and_then(|time| time.value().attr("datetime"))
        .and_then(|value| DateTime::parse_from_rfc3339(value).ok())
        .ok_or_else(incomplete)?
        .timestamp_millis();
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
    })
}

/// A one- or two-digit day that does not run on into a longer number or a clock.
fn day_number(digits: &str, rest: &str) -> Option<u32> {
    (digits.len() <= 2 && !rest.starts_with(':'))
        .then(|| digits.parse().ok())
        .flatten()
}

/// Local days named in the text; `None` when one of them is not a real date.
fn stated_days(text: &str, published: i64, zone: Tz) -> Option<Vec<NaiveDate>> {
    let published_year = DateTime::from_timestamp_millis(published)?
        .with_timezone(&zone)
        .year();
    let mut days = Vec::new();
    for found in MONTH_DAY.captures_iter(text) {
        let mut end = found.get(0)?.end();
        let Some(day) = day_number(&found[2], &text[end..]) else {
            continue;
        };
        let mut values = vec![day];
        if let Some(second) = SECOND_DAY.captures(&text[end..]) {
            let after = end + second.get(0)?.end();
            if let Some(value) = day_number(&second[1], &text[after..])
                && !MERIDIEM.is_match(&text[after..])
            {
                values.push(value);
                end = after;
            }
        }
        let stated_year = YEAR.captures(&text[end..]).and_then(|year| {
            let after = end + year.get(0)?.end();
            let runs_on = text[after..].starts_with(|c: char| c.is_ascii_digit());
            (!runs_on).then(|| year[1].parse::<i32>().ok()).flatten()
        });
        let prefix = &found[1][..3].to_lowercase();
        let month = [
            "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
        ]
        .iter()
        .position(|name| name == prefix)? as u32
            + 1;
        for value in values {
            let mut year = stated_year.unwrap_or(published_year);
            // A yearless date long before the posting belongs to the following year.
            let rolled = NaiveDate::from_ymd_opt(year, month, 1)?
                .checked_add_signed(Duration::days(i64::from(value) - 1))?
                .and_hms_opt(0, 0, 0)?
                .and_utc()
                .timestamp_millis();
            if stated_year.is_none() && rolled < published - 90 * DAY_MS {
                year += 1;
            }
            days.push(NaiveDate::from_ymd_opt(year, month, value)?);
        }
    }
    Some(days)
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

/// The archive only selects service-affecting posts; each full article supplies
/// the notice, so a truncated excerpt never decides its dates.
pub fn decode(html: &str, source: &str, options: Options<'_>) -> Result<Page, io::Error> {
    let Options {
        now_ms,
        time_zone,
        archive_url,
        route_names,
        max_age_minutes,
    } = options;
    let document = Html::parse_document(html);
    let posts = document
        .select(&Selector::parse("article.hentry.type-post").unwrap())
        .map(read_post)
        .collect::<Result<Vec<_>, _>>()?;
    let Some(oldest) = posts.last() else {
        return Err(failure("Missing news posts"));
    };
    let mut page = Page {
        notices: Vec::new(),
        partial: false,
        page_urls: Vec::new(),
    };
    let max_age = max_age_minutes.map(|minutes| minutes as i64 * 60_000);
    let recent = |published: i64| max_age.is_none_or(|age| published + age > now_ms);
    let affects_service =
        |post: &Post<'_>| DISRUPTION.is_match(&format!("{}\n{}", post.title, post.body));

    let article = match posts.as_slice() {
        [post] if post.heading.value().name() == "h1" => Some(post),
        _ => None,
    };
    // A redirected page of the wrong kind must not read as a board without advisories.
    if article.is_some() == (source == archive_url || ARCHIVE_PAGE.is_match(source)) {
        return Err(failure("Unexpected news page"));
    }
    if let Some(article) = article {
        if !affects_service(article) {
            return Ok(page);
        }
        let text = format!("{}\n{}", article.title, article.body);
        let days = stated_days(&text, article.published, time_zone);
        page.partial = days.is_none();
        let expiry = max_age.map(|age| article.published + age);
        let mut starts_at = article.published;
        let mut ends_at = expiry;
        if let Some(days) = days
            && let (Some(first_day), Some(last_day)) = (days.iter().min(), days.iter().max())
        {
            starts_at = local_midnight(*first_day, time_zone)?;
            let following = last_day
                .succ_opt()
                .ok_or_else(|| failure("Invalid notice end"))?;
            let after = local_midnight(following, time_zone)?;
            let closed = !OPEN_START.is_match(&text) || STATED_END.is_match(&text);
            ends_at = if closed {
                Some(after)
            } else {
                expiry.map(|expiry| expiry.max(after))
            };
        }
        let mut notice = json!({
            "id": source,
            "title": article.title,
            "description": article.body,
            "routes": route_ids(&text, route_names),
            "start_time": rfc3339(starts_at)?,
        });
        if let Some(end) = ends_at {
            notice["expires_at"] = json!(rfc3339(end)?);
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
        if !affects_service(post) {
            continue;
        }
        let text = format!("{}\n{}", post.title, post.body);
        let current = stated_days(&text, post.published, time_zone).is_some_and(|days| {
            days.iter().any(|day| {
                day.and_hms_opt(0, 0, 0)
                    .is_some_and(|d| d.and_utc().timestamp_millis() + 2 * DAY_MS > now_ms)
            })
        });
        if recent(post.published) || current {
            let url = link(anchor)?;
            if seen.insert(url.clone()) {
                page.page_urls.push(url);
            }
        }
    }
    // Older pages hold only older posts, so the walk ends at the first expired one.
    let next = Selector::parse("a.next.page-numbers").unwrap();
    if let Some(next) = document.select(&next).next()
        && recent(oldest.published)
    {
        let url = link(next)?;
        if seen.insert(url.clone()) {
            page.page_urls.push(url);
        }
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
