//! Twin of `noticeBlocksParser.ts` for repeated notice blocks named by selector.
use super::named_routes::{named_routes, routes_of_labels};
use super::news_flash_notices::{is_complete, rfc3339};
use super::stated_days::{captioned_days, stated_days};
use super::strip_html::{collapse_line, strip_html};
use crate::agencies::ScrapeOutcome;
use crate::util::zone::Zone;
use bytes::Bytes;
use chrono::{DateTime, NaiveDate, TimeZone};
use regex::Regex;
use scraper::{ElementRef, Html};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::{
    collections::{BTreeMap, BTreeSet},
    error::Error,
    io,
    sync::LazyLock,
};

const CATEGORY: &str = "notice-blocks";
const TITLE_LIMIT: usize = 120;
const MONTHS: [&str; 12] = [
    "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
];
/// Matches the ten pages that a self-hosted reader allows, one of them the listing.
const MAX_DETAIL_PAGES: usize = 9;

static SELECTOR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"^(?:\.([A-Za-z0-9_-]+)|\[([a-z-]+)(?:\^="([^"\\]+)")?\])((?: > [a-z][a-z0-9]*)*)$"#,
    )
    .unwrap()
});
static PUBLISHED: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^Published:?\s+(.+)$").unwrap());
static POSTED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^posted(?: on)?:? ").unwrap());
static START_DATE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^start date(?: & time)?:").unwrap());
/// `Estimated End Date:` is left out, because an estimate doesn't end a notice.
static END_DATE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^end date(?: & time)?:").unwrap());
/// `December 18, 2026` or `10/19/2026`, with an optional `at 5:00 PM`.
static LABELLED_DATE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:([a-z]{3,9})\.? ([0-9]{1,2}), ([0-9]{4})|([0-9]{1,2})/([0-9]{1,2})/([0-9]{4}))(?:,? at ([0-9]{1,2}):([0-9]{2}) ?([ap])\.?m)?\.?$").unwrap()
});
static OPEN_ENDED: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(?-u:\b)until further notice(?-u:\b)").unwrap());
static POSTED_LINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^date:").unwrap());
static PARENTHESES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\([^()]*\)").unwrap());
static LABEL_SPLIT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)&|,| and ").unwrap());
static SLASH: LazyLock<Regex> = LazyLock::new(|| Regex::new(r" ?/ ?").unwrap());
static NUMBERED_STOP_CLOSED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i-u)^(?:bus )?stop #?([0-9]+) (?:is )?(?:temporarily |permanently )?closed\.?$")
        .unwrap()
});
/// The numbered stop's own place, or the closed street it stands on. Anything else may be wider.
static STOP_CLOSED_LINE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:(?:(?:North|South|East|West|In|Out)bound )?[Ss]top (?:on|at) (?:[A-Z0-9][A-Za-z0-9'’-]*\.? (?:(?:and|at|&) )?){1,8}|(?:[A-Z0-9][A-Za-z0-9'’-]*\.? ){1,4}(?:St|Street|Ave?|Avenue|Rd|Road|Dr|Drive|Blvd|Boulevard|Ln|Lane|Ct|Court|Pl|Place|Pkwy|Parkway|Hwy|Highway)\.? )is (?:temporarily |permanently )?closed(?: (?:due to|for) (?:(?:road|street|utility|sidewalk|water main) )?(?:construction|repairs?|maintenance|work))?\.?$").unwrap()
});
static EFFECTIVE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^Effective:?\s+([0-9]{1,2})/([0-9]{1,2})/([0-9]{4})$").unwrap()
});
/// A sentence that brings the whole service back, unlike a route's or a detour's.
static SERVICE_RESUMES: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:^|[.!?] )(?:(?:regular|normal|all|bus) )?service (?:will )?resumes? ")
        .unwrap()
});
static PERIOD: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^Starts\s+(.+?)(?:\s*·\s*Ends\s+(.+))?$").unwrap());
static STAMP: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)^([a-z]{3})[a-z]*\.?\s+([0-9]{1,2}),\s*([0-9]{4})(?:\s+at\s+([0-9]{1,2}):([0-9]{2})\s*([ap])m(?:\s+[a-z]{2,5})?)?$",
    )
    .unwrap()
});
/// The stamp a site builder leaves for machines, such as `2026-12-16T08:58:35-07:00`.
static ISO_STAMP: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[0-9]{4}(?:-[0-9]{2}){2}T[0-9]{2}(?::[0-9]{2}){2}(?:Z|[+-][0-9]{2}:[0-9]{2})$")
        .unwrap()
});
/// Fragments state `start | served | end` in Unix seconds ahead of their markup.
static FRAGMENT_PERIOD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*<!--\s*([0-9]{1,11})\s*\|\s*[0-9]+\s*\|\s*([0-9]{1,11})\s*-->").unwrap()
});
static EXPIRES: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?im)^Expires:?\s+([0-9]{1,2})/([0-9]{1,2})/([0-9]{4})$").unwrap()
});
static SLASH_DATE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[0-9]+(?:/[0-9]+)+").unwrap());
/// A date stated as the day itself, after `on`, a colon or nothing.
static ON_DAY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?im)(?:^|:|(?-u:\b)on) *([0-9]+(?:/[0-9]+)+)( *[-–—])?").unwrap()
});
/// Wording that can stretch a notice beyond the day it names.
static OTHER_TIME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(?-u:\b)(?:through|thru|until|till|since|start(?:s|ed|ing)?|beg[ai]n(?:s|ning)?|continu(?:e|es|ing)|ongoing|current(?:ly)?|now|today|tonight|tomorrow|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? *[0-9])",
    )
    .unwrap()
});
static FRAGMENT_END: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)</[a-z][a-z0-9]*\s*>\s*$").unwrap());
static MAIN_START: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)<main[\s>]").unwrap());
static MAIN_END: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)</main").unwrap());
static CELL_END: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)</t[dh] ?>").unwrap());
static LINK_END: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)(</a ?>)(<a )").unwrap());
static BLOCK_START: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)<(?:p|div|li|h[1-6]|tr|table|ul|ol|section|article)[ >]").unwrap()
});
static MORE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i) ?(?-u:\b)(?:learn|read) more ?\.?$").unwrap());

/// The icon text of an expand and collapse control, which says nothing about the notice.
static TOGGLE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\+ ?[-−–—]$").unwrap());

/// A whole date with its year, such as `Friday, December 11, 2026`.
static DATE_LINE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)^(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day,? )?([a-z]{3,9}\.? [0-9]{1,2})(?:st|nd|rd|th)?,? ([0-9]{4})$",
    )
    .unwrap()
});

/// A line about its own day or days, such as `November 26-27, 2026: No service`.
static DATED_LINE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^([a-z]{3,9}\.?) ([0-9]{1,2})(?: ?[-–—] ?([0-9]{1,2}))?, ([0-9]{4}): \S")
        .unwrap()
});

static DAY_LINE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]{0,6}\.? [0-9]{1,2}(?:[^0-9:][^:]*)?: \S").unwrap()
});

#[derive(Clone, Debug, Deserialize)]
#[serde(try_from = "String")]
pub enum SectionHeading {
    /// `h1` to `h4`.
    Tag(String),
    Strong,
    /// For a page whose headings are plain boxes, written as `.name`.
    Class(String),
}

impl TryFrom<String> for SectionHeading {
    type Error = &'static str;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        match value.as_str() {
            "h1" | "h2" | "h3" | "h4" => Ok(Self::Tag(value)),
            "strong" => Ok(Self::Strong),
            _ => value
                .strip_prefix('.')
                .filter(|name| {
                    !name.is_empty()
                        && name
                            .chars()
                            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
                })
                .map(|name| Self::Class(name.to_owned()))
                .ok_or("unsupported section heading"),
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(untagged)]
pub enum SectionHeadings {
    One(SectionHeading),
    Any(Vec<SectionHeading>),
}

impl SectionHeadings {
    fn as_slice(&self) -> &[SectionHeading] {
        match self {
            Self::One(heading) => std::slice::from_ref(heading),
            Self::Any(headings) => headings,
        }
    }
}

/// The block is one flat list, and each of its headings starts a notice.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Sections {
    pub heading: SectionHeadings,
    /// A heading that is only a date says when the notices below it were posted.
    #[serde(default)]
    pub posted_dates: bool,
    pub until: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NoticeBlocks {
    pub block: String,
    pub sections: Option<Sections>,
    /// The line above a list of `December 25, 2026: …` lines, the only wording to read.
    pub dated_lines: Option<String>,
    /// The URL is an index, linking each month's page as `December 2026` and these words.
    pub month_link: Option<String>,
    /// The URL is a listing that cuts notices short, so each block's title links to the page to read.
    #[serde(default)]
    pub detail_pages: bool,
    /// Also reads what stands outside the page's main content.
    #[serde(default)]
    pub whole_page: bool,
    pub title: Option<String>,
    pub body: Option<String>,
    #[serde(default)]
    pub empty_texts: Vec<String>,
    /// An element the page always has, for a site that removes the block when there is no notice.
    pub page_marker: Option<String>,
    pub routes: Option<String>,
    #[serde(default)]
    pub title_routes: bool,
    /// Times a notice from its own `Start Date:` and `End Date:` lines, and nothing else.
    #[serde(default)]
    pub labelled_dates: bool,
    /// Reads route names from the lines above `Start Date:`.
    #[serde(default)]
    pub route_line: bool,
    /// Starts the line that lists a notice's routes, such as `Route(s) 4, 7.`
    pub route_label: Option<String>,
    #[serde(default)]
    pub fragment: bool,
    pub archive_after_minutes: Option<u32>,
    /// Holds the date the page's one notice was posted, such as `Posted on November 9, 2026`.
    pub posted: Option<String>,
}

impl NoticeBlocks {
    /// Rejects selectors the TypeScript manifest schema would reject.
    pub fn is_valid(&self) -> bool {
        [
            Some(&self.block),
            self.title.as_ref(),
            self.body.as_ref(),
            self.page_marker.as_ref(),
            self.routes.as_ref(),
            self.posted.as_ref(),
        ]
        .into_iter()
        .flatten()
        .all(|selector| SELECTOR.is_match(selector))
            && self
                .empty_texts
                .iter()
                .chain(&self.dated_lines)
                .chain(&self.month_link)
                .all(|text| !text.trim().is_empty())
            && self.sections.as_ref().is_none_or(|sections| {
                !sections.heading.as_slice().is_empty()
                    && sections
                        .until
                        .as_ref()
                        .is_none_or(|until| !until.trim().is_empty())
            })
    }
}

type RouteNames = BTreeMap<String, Vec<String>>;

fn invalid(message: &'static str) -> io::Error {
    io::Error::other(message)
}

fn has_class(element: ElementRef<'_>, name: &str) -> bool {
    element
        .value()
        .attr("class")
        .unwrap_or_default()
        .split(['\t', '\n', '\u{0C}', '\r', ' '])
        .any(|class| class == name)
}

/// The root and its descendants the selector names, in document order.
fn matching<'a>(root: ElementRef<'a>, selector: &str) -> Vec<ElementRef<'a>> {
    let Some(parts) = SELECTOR.captures(selector) else {
        return Vec::new();
    };
    let is_named = |element: ElementRef<'a>| match (parts.get(1), parts.get(2)) {
        (Some(name), _) => has_class(element, name.as_str()),
        (None, Some(attribute)) => element
            .value()
            .attr(attribute.as_str())
            .is_some_and(|value| value.starts_with(parts.get(3).map_or("", |m| m.as_str()))),
        _ => false,
    };
    let steps: Vec<&str> = parts
        .get(4)
        .map_or("", |path| path.as_str())
        .split(" > ")
        .skip(1)
        .collect();
    find(root, |element| {
        steps
            .iter()
            .rev()
            .try_fold(element, |node, tag| {
                (node.value().name() == *tag)
                    .then(|| node.parent().and_then(ElementRef::wrap))
                    .flatten()
            })
            .is_some_and(is_named)
    })
}

fn find<'a>(root: ElementRef<'a>, test: impl Fn(ElementRef<'a>) -> bool) -> Vec<ElementRef<'a>> {
    root.descendants()
        .filter_map(ElementRef::wrap)
        .filter(|element| test(*element))
        .collect()
}

fn plain(element: ElementRef<'_>) -> String {
    collapse_line(&strip_html(&element.html()))
}

fn is_media(element: ElementRef<'_>) -> bool {
    matches!(
        element.value().name(),
        "img" | "iframe" | "video" | "object" | "embed" | "picture" | "svg"
    )
}

/// An editor's leftover link names nothing; a picture or a spoken name may be a route we can't read.
fn is_blank(element: ElementRef<'_>) -> bool {
    let states = |element: ElementRef<'_>, name: &str| {
        element
            .value()
            .attr(name)
            .is_some_and(|value| !value.trim().is_empty())
    };
    plain(element).is_empty()
        && find(element, |inner| {
            is_media(inner) || states(inner, "aria-label")
        })
        .is_empty()
        && !states(element, "title")
}

fn drop_inert(document: &mut Html) {
    let ids: Vec<_> = document
        .tree
        .nodes()
        .filter(|node| {
            node.value().as_element().is_some_and(|element| {
                matches!(element.name(), "script" | "style" | "template" | "noscript")
            })
        })
        .map(|node| node.id())
        .collect();
    for id in ids {
        if let Some(mut node) = document.tree.get_mut(id) {
            node.detach();
        }
    }
}

const SECTION: &str = "data-notice-section";

/// Wraps each heading of a flat list, with everything up to the next one, in its own block.
fn sectioned(document: &Html, block: &str, sections: &Sections, zone: Zone, now: i64) -> String {
    // A date still to come is the day a notice is about, not the day it was posted.
    let is_posted = |element: ElementRef<'_>| {
        DATE_LINE
            .captures(&plain(element))
            .and_then(|date| instant(&format!("{}, {}", &date[1], &date[2]), zone))
            .is_some_and(|day| day <= now)
    };
    let is_heading = |element: ElementRef<'_>| {
        let text = plain(element);
        let name = element.value().name();
        !text.is_empty()
            && sections
                .heading
                .as_slice()
                .iter()
                .any(|heading| match heading {
                    SectionHeading::Tag(tag) => name == tag,
                    SectionHeading::Class(class) => has_class(element, class),
                    SectionHeading::Strong => {
                        name == "p"
                            && find(element, |inner| inner.value().name() == "strong")
                                .first()
                                .is_some_and(|bold| plain(*bold) == text)
                    }
                })
    };
    let ends = |element: ElementRef<'_>| {
        sections.until.as_ref().is_some_and(|until| {
            plain(element) == *until
                || find(element, is_title)
                    .into_iter()
                    .map(plain)
                    .find(|heading| !heading.is_empty())
                    .is_some_and(|heading| heading == *until)
        })
    };
    // Editors nest pasted wording in boxes, so a box that holds a heading is opened up.
    let is_box = |element: ElementRef<'_>| {
        element.value().name() == "div"
            && !is_heading(element)
            && !ends(element)
            && !find(element, is_heading).is_empty()
    };
    let mut wrapped: Vec<String> = Vec::new();
    for list in matching(document.root_element(), block) {
        let mut is_open = false;
        let mut pending: Vec<_> = list.children().rev().collect();
        while let Some(child) = pending.pop() {
            let element = ElementRef::wrap(child);
            if element.is_some_and(ends) {
                break;
            }
            if element.is_some_and(is_box) {
                pending.extend(child.children().rev());
                continue;
            }
            if element.is_some_and(is_heading) {
                wrapped.push(String::new());
                is_open = true;
                // Wording right under the date is a notice, which the date would wrongly time.
                if sections.posted_dates && element.is_some_and(is_posted) {
                    continue;
                }
            }
            let Some(section) = wrapped.last_mut().filter(|_| is_open) else {
                continue;
            };
            if let Some(element) = element {
                section.push_str(&element.html());
            } else if let Some(text) = child.value().as_text() {
                let text = text.replace('&', "&amp;").replace('<', "&lt;");
                section.push_str(&text);
            }
        }
    }
    wrapped
        .iter()
        .map(|section| format!("<div {SECTION}>{section}</div>"))
        .collect()
}

/// The local days that a dated line is about, through the end of the last one.
fn line_period(line: &str, zone: Zone) -> Option<(i64, i64)> {
    let date = DATED_LINE.captures(line)?;
    let last = date.get(3).map_or(&date[2], |last| last.as_str());
    let start = instant(&format!("{} {}, {}", &date[1], &date[2], &date[4]), zone)?;
    let last = instant(&format!("{} {last}, {}", &date[1], &date[4]), zone)?;
    let next = zone
        .timestamp_millis_opt(last)
        .single()?
        .date_naive()
        .succ_opt()?;
    let end = local(next, 0, 0, zone)?;
    (end > start).then_some((start, end))
}

/// Puts each dated line under the one `heading` in its own block, up to the next bold line.
fn dated_lines(document: &Html, block: &str, heading: &str) -> Option<String> {
    let lines_of = |element: ElementRef<'_>| -> Vec<String> {
        strip_html(&element.html())
            .split('\n')
            .filter(|line| !line.is_empty())
            .map(str::to_owned)
            .collect()
    };
    let mut lists: Vec<Vec<String>> = Vec::new();
    for block in matching(document.root_element(), block) {
        let headings: BTreeSet<String> = find(block, |element| {
            is_title(element) || matches!(element.value().name(), "strong" | "b")
        })
        .into_iter()
        .flat_map(lines_of)
        .collect();
        let lines = lines_of(block);
        for index in (0..lines.len()).filter(|index| lines[*index] == heading) {
            lists.push(
                lines[index + 1..]
                    .iter()
                    .take_while(|line| !headings.contains(*line) || DAY_LINE.is_match(line))
                    .filter(|line| DAY_LINE.is_match(line))
                    .cloned()
                    .collect(),
            );
        }
    }
    let [list] = lists.as_slice() else {
        return None;
    };
    Some(
        list.iter()
            .map(|line| line.replace('&', "&amp;").replace('<', "&lt;"))
            .map(|line| format!("<div {SECTION}>{line}</div>"))
            .collect(),
    )
}

/// Finds the current month's page. Another month's page would miss or misstate today.
fn month_page(html: &str, source: &str, zone: Zone, words: &str, now: i64) -> Option<String> {
    if !is_complete(html) {
        return None;
    }
    let month = zone.timestamp_millis_opt(now).single()?.format("%B %Y");
    let name = format!("{month} {words}").to_lowercase();
    let document = Html::parse_document(html);
    let pages: BTreeSet<Option<String>> = find(document.root_element(), |element| {
        element.value().name() == "a"
    })
    .into_iter()
    .filter(|anchor| {
        let text = plain(*anchor).to_lowercase();
        text == name || text == format!("{name}s")
    })
    .map(|anchor| {
        web_link(anchor.value().attr("href").unwrap_or_default(), source)
            .map(|link| link.split('#').next().unwrap_or_default().to_owned())
    })
    .collect();
    let mut pages = pages.into_iter();
    let (Some(Some(page)), None) = (pages.next(), pages.next()) else {
        return None;
    };
    let origin = |url: &str| reqwest::Url::parse(url).ok().map(|url| url.origin());
    (origin(&page) == origin(source) && page != source).then_some(page)
}

/// Finds the page of every notice a listing holds. One without its own page can't be read whole.
fn detail_pages(html: &str, source: &str, blocks: &NoticeBlocks) -> Option<Vec<String>> {
    if !is_complete(html) {
        return None;
    }
    let content = if blocks.whole_page {
        html
    } else {
        main_content(html)
    };
    let document = Html::parse_document(content);
    let listed = matching(document.root_element(), &blocks.block);
    if listed.is_empty() {
        return None;
    }
    let origin = |url: &str| reqwest::Url::parse(url).ok().map(|url| url.origin());
    let mut pages: Vec<String> = Vec::new();
    for block in listed {
        if blocks.empty_texts.contains(&plain(block)) {
            continue;
        }
        let titles = match &blocks.title {
            Some(selector) => matching(block, selector),
            None => find(block, is_title),
        };
        let anchor = titles.into_iter().find_map(|title| {
            find(title, |element| element.value().name() == "a")
                .first()
                .copied()
        })?;
        let link = web_link(anchor.value().attr("href").unwrap_or_default(), source)?;
        if origin(&link) != origin(source) {
            return None;
        }
        if !pages.contains(&link) {
            pages.push(link);
        }
    }
    Some(pages)
}

fn is_title(element: ElementRef<'_>) -> bool {
    matches!(
        element.value().name(),
        "h1" | "h2" | "h3" | "h4" | "h5" | "h6"
    )
}

/// Site builders inline most of a page as scripts, so only the main content is parsed.
fn main_content(html: &str) -> &str {
    match (MAIN_START.find(html), MAIN_END.find_iter(html).last()) {
        (Some(start), Some(end)) if end.start() > start.start() => {
            &html[start.start()..end.start()]
        }
        _ => html,
    }
}

/// Only block tags break a line, not source newlines. Adjoining cells and links stay apart.
fn block_lines(html: &str) -> String {
    let flat = collapse_line(html);
    let spaced = LINK_END.replace_all(&flat, "$1 $2");
    let spaced = CELL_END.replace_all(&spaced, " $0");
    BLOCK_START.replace_all(&spaced, "\n$0").into_owned()
}

fn local(date: NaiveDate, hour: u32, minute: u32, zone: Zone) -> Option<i64> {
    zone.from_local_datetime(&date.and_hms_opt(hour, minute, 0)?)
        .earliest()
        .map(|instant| instant.timestamp_millis())
}

fn instant(value: &str, zone: Zone) -> Option<i64> {
    let stamp = STAMP.captures(value)?;
    let months = [
        "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
    ];
    let word = stamp[1].to_lowercase();
    let month = months.iter().position(|name| *name == word)? as u32 + 1;
    let date = NaiveDate::from_ymd_opt(stamp[3].parse().ok()?, month, stamp[2].parse().ok()?)?;
    let Some(hour) = stamp.get(4) else {
        return local(date, 0, 0, zone);
    };
    let hour: u32 = hour.as_str().parse().ok()?;
    if !(1..=12).contains(&hour) {
        return None;
    }
    let afternoon = if stamp[6].eq_ignore_ascii_case("p") {
        12
    } else {
        0
    };
    local(date, hour % 12 + afternoon, stamp[5].parse().ok()?, zone)
}

/// When the page's one notice was posted.
fn posting_date(root: ElementRef<'_>, selector: &str, zone: Zone, now: i64) -> Option<i64> {
    let dates = matching(root, selector);
    let [date] = dates.as_slice() else {
        return None;
    };
    let text = plain(*date);
    let text = POSTED.replace(&text, "");
    let stamp = ISO_STAMP
        .is_match(&text)
        .then(|| DateTime::parse_from_rfc3339(&text).ok())
        .flatten();
    stamp
        .map(|at| at.timestamp_millis())
        .or_else(|| instant(&text, zone))
        .filter(|at| *at <= now)
}

#[derive(Default)]
struct Period {
    starts_at: i64,
    ends_at: Option<i64>,
    published_at: Option<i64>,
}

/// Reads labelled caption lines only. Anything unreadable or repeated leaves the notice open.
fn period(lines: &[&str], zone: Zone, now: i64) -> Period {
    let effective: Vec<Option<i64>> = lines
        .iter()
        .filter_map(|line| EFFECTIVE.captures(line))
        .map(|date| {
            let day = NaiveDate::from_ymd_opt(
                date[3].parse().ok()?,
                date[1].parse().ok()?,
                date[2].parse().ok()?,
            )?;
            local(day, 0, 0, zone)
        })
        .collect();
    let stated: Vec<(i64, Option<Option<i64>>)> = lines
        .iter()
        .filter_map(|line| PERIOD.captures(line))
        .filter_map(|stamps| {
            Some((
                instant(&stamps[1], zone)?,
                stamps.get(2).map(|end| instant(end.as_str(), zone)),
            ))
        })
        .collect();
    let published: Vec<Option<i64>> = lines
        .iter()
        .filter_map(|line| PUBLISHED.captures(line))
        .map(|date| instant(&date[1], zone))
        .collect();
    let published_at = match published.as_slice() {
        [Some(at)] if *at <= now => Some(*at),
        _ => None,
    };
    let (starts_at, ends_at) = match (stated.as_slice(), effective.as_slice()) {
        ([(start, end)], []) => match end.flatten() {
            None => (*start, None),
            Some(end) if end > *start => (*start, Some(end)),
            Some(_) => (published_at.unwrap_or(0), None),
        },
        ([], [start]) => (start.unwrap_or(0), None),
        _ => (published_at.unwrap_or(0), None),
    };
    Period {
        starts_at,
        ends_at,
        published_at,
    }
}

/// A date without a time starts its day, or lasts through it as an end.
fn labelled_instant(value: &str, is_end: bool, zone: Zone) -> Option<i64> {
    let parts = LABELLED_DATE.captures(value)?;
    let number = |index: usize| parts.get(index)?.as_str().parse::<u32>().ok();
    let month = match parts.get(1) {
        Some(name) => {
            let short = name.as_str().get(..3)?.to_ascii_lowercase();
            MONTHS.iter().position(|month| *month == short)? as u32 + 1
        }
        None => number(4)?,
    };
    let year = number(3).or_else(|| number(6))? as i32;
    let date = NaiveDate::from_ymd_opt(year, month, number(2).or_else(|| number(5))?)?;
    let Some(hour) = number(7) else {
        let date = if is_end { date.succ_opt()? } else { date };
        return local(date, 0, 0, zone);
    };
    if !(1..=12).contains(&hour) {
        return None;
    }
    let afternoon = if parts[9].eq_ignore_ascii_case("p") {
        12
    } else {
        0
    };
    local(date, hour % 12 + afternoon, number(8)?, zone)
}

/// The period the labelled lines state. A missing, repeated, reversed or unreadable date leaves
/// that bound open, so a notice only ends when it says so.
fn labelled_period(lines: &[&str], zone: Zone) -> Period {
    let read = |label: &Regex, is_end: bool| {
        let mut found = lines.iter().filter(|line| label.is_match(line));
        let (Some(line), None) = (found.next(), found.next()) else {
            return None;
        };
        labelled_instant(label.replace(line, "").trim(), is_end, zone)
    };
    let starts_at = read(&START_DATE, false).unwrap_or(0);
    let ends_at = if lines.iter().any(|line| OPEN_ENDED.is_match(line)) {
        None
    } else {
        read(&END_DATE, true)
    };
    let (starts_at, ends_at) = match ends_at {
        Some(end) if end <= starts_at => (0, None),
        other => (starts_at, other),
    };
    Period {
        starts_at,
        ends_at,
        published_at: None,
    }
}

/// The routes named on the lines above `Start Date:`, such as `4 Wells/Ludwig & 4 Parkview`.
fn header_routes(lines: &[&str], title: &str, route_names: &RouteNames) -> Vec<String> {
    let start = lines
        .iter()
        .position(|line| START_DATE.is_match(line))
        .unwrap_or(0);
    let named = lines[..start]
        .iter()
        .copied()
        .filter(|line| *line != title && !POSTED_LINE.is_match(line));
    listed_routes(named, route_names)
}

/// The routes on the lines that start with the publisher's own label, such as `Route(s) 4, 7.`
fn labelled_routes(lines: &[&str], label: &str, route_names: &RouteNames) -> Vec<String> {
    let named = lines.iter().filter_map(|line| {
        let head = line.get(..label.len())?;
        if !head.eq_ignore_ascii_case(label) {
            return None;
        }
        let rest = &line[label.len()..];
        let rest = rest
            .strip_prefix(" :")
            .or_else(|| rest.strip_prefix(':'))
            .unwrap_or(rest);
        Some(rest.strip_suffix('.').unwrap_or(rest))
    });
    listed_routes(named, route_names)
}

fn listed_routes<'a>(
    lines: impl Iterator<Item = &'a str>,
    route_names: &RouteNames,
) -> Vec<String> {
    let labels: Vec<String> = lines
        .flat_map(|line| {
            let line = PARENTHESES.replace_all(line, " ").replace('#', " ");
            LABEL_SPLIT
                .split(&line)
                .map(|label| collapse_line(&SLASH.replace_all(label, "/")))
                .collect::<Vec<_>>()
        })
        .filter(|label| !label.is_empty())
        .collect();
    if labels.is_empty() {
        return Vec::new();
    }
    routes_of_labels(labels.iter().map(String::as_str), route_names)
        .into_iter()
        .collect()
}

/// The public number of the one stop a notice closes, if every line says that and no more.
fn closed_stop(title: &str, lines: &[&str]) -> Option<String> {
    let code = NUMBERED_STOP_CLOSED.captures(title)?[1].to_owned();
    lines
        .iter()
        .all(|line| *line == title || STOP_CLOSED_LINE.is_match(line))
        .then_some(code)
}

/// The one day a notice is about: its title names the day it expires, and
/// nothing in it names another time. Any doubt leaves the notice open.
fn single_day(title: &str, lines: &[&str], zone: Zone) -> Option<(i64, i64)> {
    let text = lines.join("\n");
    let mut expires = EXPIRES.captures_iter(&text);
    let (Some(date), None) = (expires.next(), expires.next()) else {
        return None;
    };
    let part = |index: usize| date[index].parse::<u32>().ok();
    let day = [part(1)?, part(2)?, part(3)?];
    let rest = format!("{title}\n{}", EXPIRES.replace_all(&text, ""));
    let is_day = |named: &regex::Captures<'_>| {
        let parts: Vec<Option<u32>> = named[1].split('/').map(|part| part.parse().ok()).collect();
        named.get(2).is_none()
            && (2..=3).contains(&parts.len())
            && parts.iter().zip(day).all(|(part, day)| *part == Some(day))
    };
    let named: Vec<_> = ON_DAY.captures_iter(&rest).collect();
    let is_single = !OTHER_TIME.is_match(&rest)
        && ON_DAY.is_match(title)
        && named.iter().all(is_day)
        && named.len() == SLASH_DATE.find_iter(&rest).count();
    if !is_single {
        return None;
    }
    let date = NaiveDate::from_ymd_opt(day[2].try_into().ok()?, day[0], day[1])?;
    Some((
        local(date, 0, 0, zone)?,
        local(date.succ_opt()?, 0, 0, zone)?,
    ))
}

fn short_title(line: &str) -> String {
    let text = MORE.replace(line, "");
    let line = if text.is_empty() { line } else { &text };
    if line.chars().count() <= TITLE_LIMIT {
        return line.to_owned();
    }
    let cut: String = line.chars().take(TITLE_LIMIT).collect();
    let end = cut
        .rfind(' ')
        .filter(|space| *space > 0)
        .unwrap_or(cut.len());
    format!("{}…", &cut[..end])
}

fn web_link(href: &str, source: &str) -> Option<String> {
    if href.is_empty() || href.starts_with('#') {
        return None;
    }
    let link = reqwest::Url::parse(source).ok()?.join(href).ok()?;
    matches!(link.scheme(), "http" | "https")
        .then(|| link.as_str().replace('(', "%28").replace(')', "%29"))
}

/// One label no route is declared for may be the wider half of the scope, so it goes systemwide.
fn scope(labels: &[String], route_names: &RouteNames) -> Vec<String> {
    let ids_of = |label: &str| -> Vec<String> {
        let names = [
            label.trim().to_lowercase(),
            label
                .split(':')
                .next()
                .unwrap_or_default()
                .trim()
                .to_lowercase(),
        ];
        route_names
            .iter()
            .filter(|(_, aliases)| {
                aliases
                    .iter()
                    .any(|alias| names.contains(&alias.to_lowercase()))
            })
            .map(|(id, _)| id.clone())
            .collect()
    };
    let mut routes = BTreeSet::new();
    for label in labels {
        let whole = ids_of(label);
        // Some publishers list every route in one label, such as `4, 7`.
        let parts: Vec<Vec<String>> = if whole.is_empty() {
            label.split(',').map(ids_of).collect()
        } else {
            vec![whole]
        };
        if parts.iter().any(Vec::is_empty) {
            return Vec::new();
        }
        // A list of every route is about the whole network, so a closure in it closes the network.
        let is_list = parts.len() > 1;
        let ids: BTreeSet<String> = parts.into_iter().flatten().collect();
        if is_list && ids.len() == route_names.len() {
            return Vec::new();
        }
        routes.extend(ids);
    }
    routes.into_iter().collect()
}

fn slug(title: &str) -> String {
    let slug = title
        .to_lowercase()
        .split(|c: char| !c.is_ascii_lowercase() && !c.is_ascii_digit())
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    if slug.is_empty() {
        "notice".to_owned()
    } else {
        slug
    }
}

/// Every block is a notice, whatever its wording. Nothing outside the blocks is read.
pub fn decode(
    html: &str,
    source: &str,
    zone: Zone,
    blocks: &NoticeBlocks,
    route_names: &RouteNames,
    now: i64,
) -> Result<Value, io::Error> {
    let complete = if blocks.fragment {
        FRAGMENT_END.is_match(html)
    } else {
        is_complete(html)
    };
    if !complete {
        return Err(invalid("Truncated notice page"));
    }
    let content = if blocks.whole_page {
        html
    } else {
        main_content(html)
    };
    let mut document = Html::parse_document(&block_lines(content));
    drop_inert(&mut document);
    let posted = match &blocks.posted {
        Some(date) => Some(
            posting_date(document.root_element(), date, zone, now)
                .ok_or_else(|| invalid("Notice page has no single posting date"))?,
        ),
        None => None,
    };
    // A block that is there but can't be read is never a quiet page.
    let is_without_block = blocks.page_marker.as_ref().is_some_and(|marker| {
        matching(document.root_element(), &blocks.block).is_empty()
            && !matching(document.root_element(), marker).is_empty()
    });
    let mut selector = blocks.block.clone();
    if let Some(heading) = &blocks.dated_lines {
        let lines = dated_lines(&document, &blocks.block, heading)
            .ok_or_else(|| invalid("Dated lines need their one heading"))?;
        document = Html::parse_document(&lines);
        selector = format!("[{SECTION}]");
    } else if let Some(sections) = &blocks.sections {
        document = Html::parse_document(&sectioned(&document, &blocks.block, sections, zone, now));
        selector = format!("[{SECTION}]");
    }
    let matched = matching(document.root_element(), &selector);
    if posted.is_some() && matched.len() != 1 {
        return Err(invalid("A posting date needs the one notice it dates"));
    }
    let nested: Vec<_> = matched
        .iter()
        .flat_map(|block| matching(*block, &selector).into_iter().skip(1))
        .map(|block| block.id())
        .collect();
    let says_empty = |element: ElementRef<'_>| {
        !blocks.empty_texts.is_empty() && blocks.empty_texts.contains(&plain(element))
    };
    let stated = blocks
        .fragment
        .then(|| FRAGMENT_PERIOD.captures(html))
        .flatten()
        .and_then(|bounds| {
            let start: i64 = bounds[1].parse().ok()?;
            let end: i64 = bounds[2].parse().ok()?;
            (end > start).then_some((start * 1000, end * 1000))
        });
    let mut alerts: Vec<Value> = Vec::new();
    let mut ids: BTreeSet<String> = BTreeSet::new();
    // Numbering repeated titles from the bottom keeps the older notices' IDs.
    for &block in matched.iter().rev() {
        if nested.contains(&block.id()) {
            continue;
        }
        let text = strip_html(&block.html());
        let lines: Vec<&str> = text.split('\n').filter(|line| !line.is_empty()).collect();
        let has_media = !find(block, is_media).is_empty();
        if (lines.is_empty() && !has_media) || says_empty(block) {
            continue;
        }
        let lines: Vec<&str> = lines
            .into_iter()
            .filter(|line| !TOGGLE.is_match(line))
            .collect();
        let headings = match &blocks.title {
            Some(selector) => matching(block, selector),
            None => find(block, is_title),
        };
        let body: Vec<String> = blocks
            .body
            .iter()
            .flat_map(|selector| matching(block, selector))
            .map(|entry| strip_html(&entry.html()))
            .collect();
        let body_lines: Vec<&str> = body
            .iter()
            .flat_map(|text| text.split('\n'))
            .filter(|line| !line.is_empty() && !TOGGLE.is_match(line))
            .collect();
        // Beside route labels, the block's own first line may only be a label.
        let first_line = blocks
            .routes
            .as_ref()
            .and_then(|_| body_lines.first())
            .or_else(|| lines.first());
        // An image-only notice still lists, pointing the rider at the page.
        let title = headings
            .into_iter()
            .map(plain)
            .find(|heading| !heading.is_empty())
            .or_else(|| first_line.map(|line| short_title(line)))
            .unwrap_or_else(|| "Notice".to_owned());
        let labelled = blocks
            .routes
            .as_ref()
            .map(|selector| matching(block, selector))
            .unwrap_or_default();
        // A container of route links holds one label per link.
        let labels: Vec<ElementRef<'_>> = labelled
            .into_iter()
            .flat_map(|entry| {
                let linked = find(entry, |element| element.value().name() == "a");
                if linked.is_empty() {
                    vec![entry]
                } else {
                    linked
                }
            })
            .collect();
        let wording = if body_lines.is_empty() {
            &lines
        } else {
            &body_lines
        };
        let mut description: Vec<String> = wording
            .iter()
            .filter(|line| **line != title)
            .map(|line| (*line).to_owned())
            .collect();
        let mut links: Vec<String> = Vec::new();
        // Cards often link one page twice, so only the first link to it is kept.
        let mut linked: HashSet<String> = HashSet::new();
        for anchor in find(block, |element| element.value().name() == "a") {
            let is_route = labels.iter().any(|label| label.id() == anchor.id());
            let Some(link) = (!is_route)
                .then(|| web_link(anchor.value().attr("href").unwrap_or_default(), source))
                .flatten()
            else {
                continue;
            };
            if !linked.insert(link.clone()) {
                continue;
            }
            let label = plain(anchor).replace(['[', ']'], "");
            // A block that is itself the link already states its wording above.
            let label = if anchor.id() == block.id() || label == title || label.is_empty() {
                "Details"
            } else {
                &label
            };
            links.push(format!("[{label}]({link})"));
        }
        if links.is_empty() {
            links.push(format!("[Details]({source})"));
        }
        description.append(&mut links);
        let listed = blocks
            .dated_lines
            .as_ref()
            .and_then(|_| line_period(lines.first()?, zone));
        let mut times = match listed {
            Some((start, end)) => Period {
                starts_at: start,
                ends_at: Some(end),
                published_at: None,
            },
            None if blocks.labelled_dates => labelled_period(&lines, zone),
            None => period(&lines, zone, now),
        };
        if posted.is_some() {
            if times.starts_at == times.published_at.unwrap_or(0) {
                times.starts_at = posted.unwrap_or(0);
            }
            times.published_at = posted;
        }
        if let Some((from, until)) = stated
            && times.starts_at == 0
            && times.ends_at.is_none()
        {
            times.starts_at = from;
            times.ends_at = Some(until);
        }
        // Labelled dates are the only ones such a page's notices are timed by.
        let is_open = |times: &Period| {
            !blocks.labelled_dates
                && times.starts_at == times.published_at.unwrap_or(0)
                && times.ends_at.is_none()
        };
        let unpublished: Vec<&str> = lines
            .iter()
            .copied()
            .filter(|line| !PUBLISHED.is_match(line))
            .collect();
        if is_open(&times)
            && let Some((first, last)) = captioned_days(&title, &unpublished, now, zone)
            && let Some(start) = first.map_or(Some(times.starts_at), |day| local(day, 0, 0, zone))
            && let Some(end) = last.succ_opt().and_then(|day| local(day, 0, 0, zone))
            && end > start
        {
            times.starts_at = start;
            times.ends_at = Some(end);
        }
        if !blocks.labelled_dates
            && times.starts_at == 0
            && times.ends_at.is_none()
            && let Some((start, end)) = single_day(&title, &lines, zone)
        {
            times.starts_at = start;
            times.ends_at = Some(end);
        }
        // An `Effective` day only starts a notice. One that says when service resumes also ends.
        if times.ends_at.is_none()
            && lines.iter().any(|line| EFFECTIVE.is_match(line))
            && wording.iter().any(|line| SERVICE_RESUMES.is_match(line))
        {
            let stated: Vec<&str> = wording
                .iter()
                .copied()
                .filter(|line| !EFFECTIVE.is_match(line) && !PUBLISHED.is_match(line))
                .collect();
            let days = stated_days(&title, &stated, times.published_at.unwrap_or(now), zone);
            if let Some((first, last)) = days
                && let Some(start) = local(first, 0, 0, zone)
                && let Some(end) = last.succ_opt().and_then(|day| local(day, 0, 0, zone))
                && start >= times.starts_at
            {
                times.ends_at = Some(end);
            }
        }
        // A publication date only stands in for a period the notice does not state.
        if is_open(&times) {
            let stated: Vec<&str> = wording
                .iter()
                .copied()
                .filter(|line| !PUBLISHED.is_match(line))
                .collect();
            let days = stated_days(&title, &stated, times.published_at.unwrap_or(now), zone);
            if let Some((first, last)) = days
                && let Some(start) = local(first, 0, 0, zone)
                && let Some(end) = last.succ_opt().and_then(|day| local(day, 0, 0, zone))
            {
                times.starts_at = start;
                times.ends_at = Some(end);
            }
        }
        let archived = blocks
            .archive_after_minutes
            .zip(times.published_at)
            .is_some_and(|(limit, at)| now - at > i64::from(limit) * 60_000);
        let base = format!("{source}#{}", slug(&title));
        let mut id = base.clone();
        let mut copy = 2;
        while !ids.insert(id.clone()) {
            id = format!("{base}-{copy}");
            copy += 1;
        }
        let labels: Vec<String> = labels
            .into_iter()
            .filter(|label| !is_blank(*label))
            .map(plain)
            .collect();
        let routes = if let Some(label) = &blocks.route_label {
            labelled_routes(&lines, label, route_names)
        } else if blocks.route_line {
            header_routes(&lines, &title, route_names)
        } else if blocks.title_routes && labels.is_empty() {
            named_routes(&title, &wording.join("\n"), route_names)
                .into_iter()
                .collect()
        } else {
            scope(&labels, route_names)
        };
        let suffix = if archived {
            "-archive"
        } else if (blocks.title_routes || blocks.route_label.is_some()) && routes.is_empty() {
            "-unrouted"
        } else {
            ""
        };
        // A label or route the page states beside the stop keeps the notice as wide as it was.
        let code = if labels.is_empty() && routes.is_empty() {
            closed_stop(&title, &lines)
        } else {
            None
        };
        let mut alert = json!({
            "id": id,
            "title": title,
            "description": description.join("\n"),
            "effect": "UNKNOWN_EFFECT",
            "category": format!("{CATEGORY}{suffix}"),
            "routes": routes,
            "stopScoped": code.is_some(),
            "start_time": rfc3339(times.starts_at),
        });
        if let Some(code) = code {
            let stop = format!("Stop {code}");
            alert["stops"] = json!([stop]);
            alert["targets"] = json!([{ "stopId": stop, "stopCode": code }]);
        }
        if let Some(end) = times.ends_at {
            alert["expires_at"] = json!(rfc3339(end));
        }
        alerts.push(alert);
    }
    if alerts.is_empty()
        && blocks.dated_lines.is_none()
        && !is_without_block
        && find(document.root_element(), says_empty).is_empty()
    {
        return Err(invalid("No notice blocks; recovery is unconfirmed"));
    }
    alerts.reverse();
    Ok(Value::Array(alerts))
}

pub async fn scrape(
    client: &crate::upstream::Client,
    url: &str,
    zone: Zone,
    blocks: &NoticeBlocks,
    route_names: &RouteNames,
) -> Result<ScrapeOutcome, Box<dyn Error + Send + Sync>> {
    let now = chrono::Utc::now().timestamp_millis();
    let mut html = String::from_utf8(client.download(url, 8 * 1024 * 1024).await?.to_vec())?;
    let mut page = url.to_owned();
    if let Some(words) = &blocks.month_link {
        page = month_page(&html, url, zone, words, now).ok_or(crate::upstream::Failure::Decode)?;
        html = String::from_utf8(client.download(&page, 8 * 1024 * 1024).await?.to_vec())?;
    }
    let alerts = if blocks.detail_pages {
        let mut alerts = Vec::new();
        let pages = detail_pages(&html, url, blocks).ok_or(crate::upstream::Failure::Decode)?;
        for page in pages.into_iter().take(MAX_DETAIL_PAGES) {
            let html = String::from_utf8(client.download(&page, 8 * 1024 * 1024).await?.to_vec())?;
            match decode(&html, &page, zone, blocks, route_names, now) {
                Ok(Value::Array(mut read)) => alerts.append(&mut read),
                _ => return Err(crate::upstream::Failure::Decode.into()),
            }
        }
        Value::Array(alerts)
    } else {
        decode(&html, &page, zone, blocks, route_names, now)
            .map_err(|_| crate::upstream::Failure::Decode)?
    };
    Ok(ScrapeOutcome {
        bytes: Bytes::from(serde_json::to_vec(&alerts)?),
        partial: true,
        content_type: "application/json",
    })
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    #[test]
    fn test_matches_the_shared_notice_blocks_contract() {
        let contract: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/notice-blocks/contract.json"
        ))
        .unwrap();
        let shared = &contract["notice"];
        let route_names = serde_json::from_value(contract["routeNames"].clone()).unwrap();
        for entry in contract["cases"].as_array().unwrap() {
            let blocks: super::NoticeBlocks =
                serde_json::from_value(entry["noticeBlocks"].clone()).unwrap();
            assert!(blocks.is_valid(), "{}", entry["name"]);
            let result = super::decode(
                entry["html"].as_str().unwrap(),
                contract["source"].as_str().unwrap(),
                contract["timeZone"].as_str().unwrap().parse().unwrap(),
                &blocks,
                &route_names,
                entry
                    .get("now")
                    .unwrap_or(&contract["now"])
                    .as_i64()
                    .unwrap(),
            );
            if entry["error"] == true {
                assert!(result.is_err(), "{}", entry["name"]);
                continue;
            }
            let expected: Vec<_> = entry["notices"]
                .as_array()
                .unwrap()
                .iter()
                .map(|notice| {
                    let mut alert = json!({
                        "id": notice["id"],
                        "title": notice["title"],
                        "description": notice["description"],
                        "effect": shared["effect"],
                        "category": notice.get("category").unwrap_or(&shared["category"]),
                        "routes": notice.get("routeIds").unwrap_or(&shared["routeIds"]),
                        "stopScoped": notice.get("stopScoped").unwrap_or(&shared["stopScoped"]),
                        "start_time": super::rfc3339(notice.get("startsAt").unwrap_or(&shared["startsAt"]).as_i64().unwrap()),
                    });
                    if let Some(stops) = notice.get("affectedStations") {
                        alert["stops"] = stops.clone();
                        alert["targets"] = notice["targets"].clone();
                    }
                    if let Some(end) = notice.get("endsAt") {
                        alert["expires_at"] = json!(super::rfc3339(end.as_i64().unwrap()));
                    }
                    alert
                })
                .collect();
            assert_eq!(result.unwrap(), json!(expected), "{}", entry["name"]);
        }
    }

    #[test]
    fn test_finds_the_shared_month_pages() {
        let contract: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/notice-blocks/contract.json"
        ))
        .unwrap();
        for entry in contract["monthPages"].as_array().unwrap() {
            let page = super::month_page(
                entry["html"].as_str().unwrap(),
                contract["source"].as_str().unwrap(),
                contract["timeZone"].as_str().unwrap().parse().unwrap(),
                contract["monthLink"].as_str().unwrap(),
                entry
                    .get("now")
                    .unwrap_or(&contract["now"])
                    .as_i64()
                    .unwrap(),
            );
            assert_eq!(page.as_deref(), entry["page"].as_str(), "{}", entry["name"]);
        }
    }

    #[test]
    fn test_finds_the_shared_detail_pages() {
        let contract: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/notice-blocks/contract.json"
        ))
        .unwrap();
        for entry in contract["detailPages"].as_array().unwrap() {
            let blocks = serde_json::from_value(entry["noticeBlocks"].clone()).unwrap();
            let pages = super::detail_pages(
                entry["html"].as_str().unwrap(),
                contract["source"].as_str().unwrap(),
                &blocks,
            );
            assert_eq!(
                pages.map(|pages| json!(pages)),
                entry.get("pages").cloned(),
                "{}",
                entry["name"]
            );
        }
    }

    #[test]
    fn rejects_selectors_outside_the_shared_grammar() {
        for block in ["div", ".a .b", "[role=\"row\"]", ""] {
            let blocks = super::NoticeBlocks {
                block: block.to_owned(),
                ..Default::default()
            };
            assert!(!blocks.is_valid(), "{block}");
        }
    }
}
