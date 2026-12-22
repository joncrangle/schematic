//! Twin of `statedDays.ts`: the one day or range a whole notice says it is about.
use crate::util::zone::Zone;
use chrono::{Datelike, Days, NaiveDate, TimeZone};
use regex::{Captures, Regex, RegexBuilder};
use std::sync::LazyLock;

/// Text is lower-cased with ASCII dashes, so both twins share every pattern verbatim.
fn ascii(pattern: &str) -> Regex {
    RegexBuilder::new(pattern).unicode(false).build().unwrap()
}

const DATE: &str = "<";
const RANGE: &str = ">";
const WEEKDAY: &str =
    r"((?:mon|tues|wednes|thurs|fri|satur|sun)day|mon|tues?|wed|thu(?:rs?)?|fri|sat|sun),? ";
const MONTH: &str = r"(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const DAY_YEAR: &str = r"([0-9]{1,2})(?:st|nd|rd|th)?(?:,? ([0-9]{4}))?";
const JOIN: &str = r",? ?(-|\b(?:through|thru|to|until|till|and)\b|&) ?";
const SLASHED: &str = r"([0-9]{1,2})/([0-9]{1,2})(?:/([0-9]{4}|[0-9]{2}))?";
static WORDED_DATE: LazyLock<Regex> = LazyLock::new(|| {
    ascii(&format!(
        r"\b(?:{WEEKDAY})?{MONTH} ?{DAY_YEAR}(?:{JOIN}(?:{WEEKDAY})?(?:{MONTH} ?)?{DAY_YEAR})?\b"
    ))
});
static SLASHED_DATE: LazyLock<Regex> = LazyLock::new(|| {
    ascii(&format!(
        r"\b(?:{WEEKDAY})?{SLASHED}(?:{JOIN}(?:{WEEKDAY})?{SLASHED})?\b"
    ))
});
static HOLIDAY: LazyLock<Regex> = LazyLock::new(|| {
    ascii(r"\b(?:(christmas|new year'?s)(?: (eve|day))?|(independence day)|(juneteenth))\b")
});
static ABBREVIATION: LazyLock<Regex> = LazyLock::new(|| {
    ascii(
        r"\b(jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec|mon|tues?|wed|thu(?:rs?)?|fri|sat|sun)\.",
    )
});
static SENTENCE_END: LazyLock<Regex> = LazyLock::new(|| ascii(r"[.!?;|]+(?: +|$)"));
static WILL_HAVE: LazyLock<Regex> = LazyLock::new(|| ascii(r"\bwill (?:not )?have\b"));
/// Wording that sounds like a present state or an open end but states neither.
static HARMLESS: LazyLock<Regex> = LazyLock::new(|| {
    ascii(
        r"\bcontinue (?:your|their) (?:trip|journey|travel|ride)s?\b|\bwill continue to (?:operate|run)(?: as (?:scheduled|normal|usual)| normally| regularly)?$|\b(?:is|are) (?:encouraged|advised|asked|reminded|urged|invited|welcome|requested)\b|\bif [a-z0-9' ]{1,30} (?:is|are) (?:available|needed|required|necessary|possible)\b|\bin (?:observance|recognition|celebration|honou?r) of(?: the)? <|\bduring (?:this|these|the) (?:times?|periods?|holidays?|dates|closures?|shutdowns?)\b",
    )
});
static WEEKEND_SCHEDULE: LazyLock<Regex> = LazyLock::new(|| {
    ascii(
        r"\b(?:a|an|the|its|on) (?:regular )?(?:saturday|sunday)(?:/holiday)? (?:schedule|service)\b",
    )
});
static OPENED_RANGE: LazyLock<Regex> =
    LazyLock::new(|| ascii(r"\b(?:from|between|starting|beginning)(?: on)? >"));
/// Any other time, or wording that can stretch the notice beyond the days it names.
static OTHER_TIME: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        r"\b(?:since|until|till|start(?:s|ed|ing)?|beg[aiu]n(?:s|ning)?|continu[a-z]*|ongoing|current(?:ly)?|now|today|tonight|tomorrow|yesterday|remain[a-z]*|still|already|longer|permanent(?:ly)?|indefinite(?:ly)?|further notice|extend[a-z]*|postpon[a-z]*|reschedul[a-z]*|re-?open[a-z]*|restor[a-z]*|launch[a-z]*|opened|end(?:s|ed|ing)?|expire[sd]?|onwards?|beyond|later|tbd|recently|during|days|weekdays|weekends|weeknights|weeks?|months?|evenings?|nights?|overnight|midnight)\b",
        r"\b(?:this|next|last|following|past|coming) (?:day|weekend|year|few|season|spring|summer|fall|autumn|winter)\b",
        r"\b(?:through|thru) (?:the )?(?:spring|summer|fall|autumn|winter|holidays?|season|new|early|mid|late|[0-9])",
        r"\breturn(?:s|ed|ing)? to (?:normal|regular|service)\b",
        r"\b[0-9]{1,2}(?::[0-9]{2})? ?[ap]\.?m\b|[0-9]:[0-9]{2}|[<>](?: ?[ap]\.?m\b|:[0-9])",
        r"\b(?:jan(?:uary)?|feb(?:ruary)?|march|apr(?:il)?|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b|\b(?:mar|may) [0-9]|\b(?:in|of|by|early|mid|late|this|next)[ -]may\b",
        r"\b(?:(?:mon|tues|wednes|thurs|fri|satur|sun)days?|mon|tues?|wed|thu(?:rs?)?|fri|sat|sun)\b",
        r"\b20[2-9][0-9]\b|[0-9]/[0-9]|\b[0-9]{1,2}-[0-9]{1,2}-[0-9]{2,4}\b|\bthe [0-9]{1,2}(?:st|nd|rd|th)\b",
        r"[<>],? ?(?:and|or|&|,|\+|/|-|through|thru|to) ?(?:the )?[0-9]|[<>] ?(?:/|(?:and|or|&|\+) ?[<>])",
        r"\b(?:by|before|after|from|to|than|past|of|through|thru)(?: the)?(?: end of)? ?[<>]",
    ]
    .into_iter()
    .map(ascii)
    .collect()
});
/// Dates of these are never when service changes.
static ADMINISTRATIVE: LazyLock<Regex> = LazyLock::new(|| {
    ascii(
        r"\b(?:comments?|deadlines?|sales?|sold|tickets?|fares?|passes|purchas[a-z]*|buy|book[a-z]*|reserv[a-z]*|refund[a-z]*|register|registration|apply|applications?|hearings?|meetings?|survey|feedback|propos[a-z]*|vote|updated?|posted|publish[a-z]*|issued|revised|effective|announc[a-z]*|hiring|events?|notif[a-z]*)\b",
    )
});
static SERVICE: LazyLock<Regex> = LazyLock::new(|| {
    ascii(
        r"\b(?:service|trains?|bus(?:es)?|routes?|stations?|stops?|schedules?|trips?|rail|lines?|shuttles?|trolleys?|ferr(?:y|ies)|closures?|closed|detours?|operat[a-z]*|run|running)\b",
    )
});
static DISRUPTION: LazyLock<Regex> = LazyLock::new(|| {
    ascii(
        r"\b(?:delay|disrupt|detour|suspen|cancel|annul|skip|bypass|relocat|substitut|shuttle|construction|repair|maintenance|terminat|crowd|weather|snow|flood|storm|strike|incident|accident|emergenc|police|problem|issue|expect|slow|damag|signal|outage|inoperable|unavailable)|\b(?:late|clos(?:e|ed|es|ing|ures?)|halt(?:s|ed|ing)?|stopped|out of (?:service|order)|broken|no|not|without|reduced|limited|modified|moved|changed|altered|adjusted|instead|via|hourly|replacement bus(?:es)?|bus(?:es)? replac[a-z]*|track ?work|short[ -]turn[a-z]*|single[ -]track[a-z]*|ice|icy|down)\b|n't\b",
    )
});
/// A title naming only a kind of change adds none to a body that dates every one.
static GENERIC_TITLE: LazyLock<Regex> = LazyLock::new(|| {
    ascii(
        r"^(?:(?:planned|scheduled|upcoming|temporary|holiday|service|station|stop|route|track|work|trackwork|maintenance|construction|closures?|disruptions?|suspensions?|cancellations?|detours?|changes?|alerts?|notices?|advisory|advisories)(?:[ :-]+|$))+$",
    )
});
static CLAUSE: LazyLock<Regex> = LazyLock::new(|| ascii(r", | - |: | (?:and|but|while) "));
static CAUSE: LazyLock<Regex> = LazyLock::new(|| ascii(r"^(?:due to|because of|as a result of)\b"));
static PRESENT: LazyLock<Regex> = LazyLock::new(|| {
    ascii(
        r"\b(?:is|are|am|was|were|been|being|has|have|had)\b|\b(?:it|there|that|we|they|here|you)'(?:s|re|ve)\b",
    )
});
static STATE: LazyLock<Regex> = LazyLock::new(|| ascii(r"\b(?:is|are)\b"));
static SECOND_CLAUSE: LazyLock<Regex> =
    LazyLock::new(|| ascii(r",|\b(?:and|but|or|while|although|with|will|which)\b"));
static FUTURE: LazyLock<Regex> = LazyLock::new(|| ascii(r"\b(?:will|won't)\b"));
static FUTURE_TWICE: LazyLock<Regex> =
    LazyLock::new(|| ascii(r"\b(?:will|won't)\b[ -~]*\b(?:will|won't)\b"));
static RESUMED: LazyLock<Regex> = LazyLock::new(|| ascii(r"\bresum"));
static MARKED: LazyLock<Regex> = LazyLock::new(|| ascii("[<>],?"));

/// A caption that gives the notice's whole period, such as `Effective: < - <`.
static CAPTION: LazyLock<Regex> = LazyLock::new(|| ascii(r"^effective(?:: ?>|( until):? ?<)$"));
/// Checked against the caption's days, so these words add no other time.
static CAPTION_BOUND: LazyLock<Regex> =
    LazyLock::new(|| ascii(r"\b(?:starting|beginning|until|through|thru)(?: on)? ([<>])"));
static IMMEDIATE: LazyLock<Regex> = LazyLock::new(|| ascii(r"\bimmediate(?:ly)?\b"));
static TOMORROW: LazyLock<Regex> = LazyLock::new(|| ascii(r"\btomorrow\b"));
static CHRISTMAS_EVENT: LazyLock<Regex> =
    LazyLock::new(|| ascii(r"\bchristmas (?:stroll|parade|market|festival|tree)\b"));
static HOLIDAY_WEEKDAY: LazyLock<Regex> =
    LazyLock::new(|| ascii(r"\b(?:easter (?:sunday|monday)|good friday|black friday)\b"));
/// A holiday this reader can't date.
static UNDATED_HOLIDAY: LazyLock<Regex> =
    LazyLock::new(|| ascii(r"\b(?:thanksgiving|easter|eve)\b|[a-z'] day\b"));

/// A year left out must be near, and a stated one far in the past is likely a typing error.
const NEAR: i64 = 90;
const MONTHS: [&str; 12] = [
    "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
];

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Worded,
    Slashed,
    Holiday,
}

#[derive(Clone, Copy)]
struct Mention {
    kind: Kind,
    has_year: bool,
    first: NaiveDate,
    last: NaiveDate,
}

/// One side of a range: weekday, month name or number, day and year.
#[derive(Default)]
struct Side<'a> {
    weekday: Option<&'a str>,
    month: Option<&'a str>,
    day: &'a str,
    year: Option<&'a str>,
}

impl Side<'_> {
    fn month(&self) -> Option<u32> {
        let month = self.month?;
        month.parse().ok().or_else(|| {
            let index = MONTHS.iter().position(|name| month.starts_with(name))?;
            u32::try_from(index + 1).ok()
        })
    }

    fn year(&self) -> Option<i32> {
        let year = self.year?;
        let century = if year.len() == 2 { 2000 } else { 0 };
        year.parse::<i32>().ok().map(|year| century + year)
    }

    fn is_on(&self, date: NaiveDate) -> bool {
        self.weekday
            .is_none_or(|weekday| weekday.starts_with(&date.weekday().to_string().to_lowercase()))
    }
}

fn mention(
    kind: Kind,
    start: &Side<'_>,
    join: Option<(&str, Side<'_>)>,
    is_between: bool,
    reference: NaiveDate,
) -> Option<Mention> {
    let month = start.month().filter(|month| (1..=12).contains(month))?;
    let day: u32 = start.day.parse().ok()?;
    let end = join.as_ref().map(|(_, end)| end);
    let end_month = match end {
        Some(end) if end.month.is_some() => end.month()?,
        _ => month,
    };
    let crosses = i32::from(end_month < month);
    // A year left out is the one that puts the start nearest.
    let nearest = || {
        let distance = |year: i32| {
            NaiveDate::from_ymd_opt(year, month, 1).map(|date| {
                (date + Days::new(u64::from(day)) - Days::new(1) - reference)
                    .num_days()
                    .abs()
            })
        };
        (reference.year() - 1..=reference.year() + 1).min_by_key(|year| distance(*year))
    };
    let end_year = end.and_then(Side::year);
    let year = start
        .year()
        .or_else(|| end_year.map(|year| year - crosses))
        .or_else(nearest)?;
    let first = NaiveDate::from_ymd_opt(year, month, day)?;
    let last = match end {
        Some(end) => NaiveDate::from_ymd_opt(
            end_year.unwrap_or(year + crosses),
            end_month,
            end.day.parse().ok()?,
        )?,
        None => first,
    };
    if first.year() < 1970 || last < first {
        return None;
    }
    if !start.is_on(first) || end.is_some_and(|end| !end.is_on(last)) {
        return None;
    }
    // "December 24 and 26" are two days, not three.
    let is_list = join
        .as_ref()
        .is_some_and(|(join, _)| matches!(*join, "and" | "&"));
    if is_list && !is_between && Some(last) != first.succ_opt() {
        return None;
    }
    Some(Mention {
        kind,
        has_year: start.year.is_some() || end_year.is_some(),
        first,
        last,
    })
}

/// Replaces each date with a marker. `None` when one is not a readable date.
fn read_dates(sentence: &str, reference: NaiveDate) -> Option<(String, Vec<Mention>)> {
    let mut mentions: Vec<Option<Mention>> = Vec::new();
    let mut text = sentence.to_owned();
    for (kind, pattern) in [(Kind::Worded, &WORDED_DATE), (Kind::Slashed, &SLASHED_DATE)] {
        text = pattern
            .replace_all(&text, |date: &Captures<'_>| {
                let side = |from: usize| Side {
                    weekday: date.get(from).map(|part| part.as_str()),
                    month: date.get(from + 1).map(|part| part.as_str()),
                    day: date.get(from + 2).map_or("", |part| part.as_str()),
                    year: date.get(from + 3).map(|part| part.as_str()),
                };
                let join = date.get(5).map(|join| (join.as_str(), side(6)));
                let marker = if join.is_some() { RANGE } else { DATE };
                let is_between = sentence.contains(&format!("between {}", &date[0]));
                mentions.push(mention(kind, &side(1), join, is_between, reference));
                marker
            })
            .into_owned();
    }
    text = HOLIDAY
        .replace_all(&text, |day: &Captures<'_>| {
            let is_eve = day.get(2).is_some_and(|part| part.as_str() == "eve");
            let (month, day) = match day.get(1).map(|part| part.as_str()) {
                Some("christmas") => ("dec", if is_eve { "24" } else { "25" }),
                Some(_) if is_eve => ("dec", "31"),
                Some(_) => ("jan", "1"),
                None if day.get(3).is_some() => ("jul", "4"),
                None => ("jun", "19"),
            };
            let side = Side {
                month: Some(month),
                day,
                ..Side::default()
            };
            mentions.push(mention(Kind::Holiday, &side, None, false, reference));
            DATE
        })
        .into_owned();
    let mentions = mentions.into_iter().collect::<Option<Vec<_>>>()?;
    Some((text, mentions))
}

/// A present state beside its date is that day's, unless another clause may be about now.
fn is_dated_state(text: &str) -> bool {
    let Some(verb) = STATE.find(text) else {
        return !PRESENT.is_match(text);
    };
    let before = &text[..verb.start()];
    let after = MARKED.replace_all(&text[verb.end()..], "");
    !DISRUPTION.is_match(before)
        && !PRESENT.is_match(before)
        && !PRESENT.is_match(&after)
        && !FUTURE.is_match(before)
        && !SECOND_CLAUSE.is_match(&after)
}

/// Two changes in one sentence, only one of them dated, may start at different times.
fn has_undated_change(text: &str) -> bool {
    let is_dated = |clause: &str| clause.contains(['<', '>']);
    CLAUSE
        .split(text)
        .any(|clause| is_dated(clause) && DISRUPTION.is_match(clause))
        && CLAUSE.split(text).any(|clause| {
            !is_dated(clause)
                && DISRUPTION.is_match(clause)
                && !FUTURE.is_match(clause)
                && !CAUSE.is_match(clause)
        })
}

fn sentences(text: &str) -> Vec<String> {
    let text: String = text
        .to_lowercase()
        .chars()
        .map(|c| match c {
            '\u{2018}' | '\u{2019}' => '\'',
            '\u{2010}'..='\u{2015}' | '\u{2212}' => '-',
            '<' | '>' => ' ',
            _ => c,
        })
        .collect();
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let flat = ABBREVIATION.replace_all(&flat, "$1");
    SENTENCE_END.split(&flat).map(str::to_owned).collect()
}

/// The days a notice's one `Effective` caption gives, without a first day when it gives only
/// an end. Any other wording that may reach beyond them reads nothing, so the notice applies now.
pub fn captioned_days(
    title: &str,
    lines: &[&str],
    now: i64,
    zone: Zone,
) -> Option<(Option<NaiveDate>, NaiveDate)> {
    let reference = zone.timestamp_millis_opt(now).single()?.date_naive();
    let mut captions: Vec<(Option<NaiveDate>, NaiveDate)> = Vec::new();
    let mut rest = sentences(title);
    for sentence in lines
        .iter()
        .filter(|line| **line != title)
        .flat_map(|line| sentences(line))
    {
        let caption = read_dates(&sentence, reference).and_then(|(text, dates)| {
            let is_end = CAPTION.captures(text.trim())?.get(1).is_some();
            let days = dates
                .first()
                .filter(|day| day.has_year && day.kind == Kind::Worded)?;
            Some(((!is_end).then_some(days.first), days.last))
        });
        match caption {
            Some(caption) => captions.push(caption),
            None => rest.push(sentence),
        }
    }
    let [(first, last)] = captions[..] else {
        return None;
    };
    let mut is_relative = false;
    for sentence in rest {
        let (text, dates) = read_dates(&CHRISTMAS_EVENT.replace_all(&sentence, "event"), last)?;
        let is_dated = dates.iter().any(|day| day.kind != Kind::Holiday);
        is_relative |= TOMORROW.is_match(&text);
        let text = HARMLESS.replace_all(&text, "");
        let text = TOMORROW.replace_all(&text, "");
        let text = HOLIDAY_WEEKDAY.replace_all(&text, if is_dated { "" } else { "$0" });
        let text = OPENED_RANGE.replace_all(&text, RANGE);
        let text = CAPTION_BOUND.replace_all(&text, "$1");
        let is_beyond =
            |day: &Mention| day.last > last || first.is_some_and(|first| first > day.first);
        if IMMEDIATE.is_match(&text)
            || OTHER_TIME.iter().any(|pattern| pattern.is_match(&text))
            || (!is_dated && UNDATED_HOLIDAY.is_match(&text))
            || dates.iter().any(is_beyond)
        {
            return None;
        }
    }
    // A start far ahead, or an end a year ago, is likely a typing error in the year.
    let age = (reference - last).num_days();
    if first.is_some_and(|first| (first - reference).num_days() > NEAR)
        || (301..=366).contains(&age)
    {
        return None;
    }
    // The caption may give the day the notice was posted, not the day after it.
    let last = if is_relative { last.succ_opt()? } else { last };
    Some((first, last))
}

/// Every date must agree, and every sentence must be about those days or harmless. Any
/// doubt reads nothing, so the notice applies now. Both days are inclusive.
pub fn stated_days(
    title: &str,
    lines: &[&str],
    now: i64,
    zone: Zone,
) -> Option<(NaiveDate, NaiveDate)> {
    let reference = zone.timestamp_millis_opt(now).single()?.date_naive();
    let mut mentions: Vec<Mention> = Vec::new();
    let mut resumed: Vec<NaiveDate> = Vec::new();
    let mut undated: Vec<String> = Vec::new();
    let mut is_title_dated = false;
    let mut is_service = false;
    let read = std::iter::once((title, true)).chain(
        lines
            .iter()
            .filter(|line| **line != title)
            .map(|line| (*line, false)),
    );
    for (sentence, is_title) in read.flat_map(|(text, is_title)| {
        sentences(text)
            .into_iter()
            .map(move |sentence| (sentence, is_title))
    }) {
        let (text, dates) = read_dates(&sentence, reference)?;
        let text = text.trim_matches([' ', ':', ',', '(', ')', '"', '-']);
        let text = WILL_HAVE.replace_all(text, "will");
        let text = HARMLESS.replace_all(&text, "");
        let text = WEEKEND_SCHEDULE.replace_all(&text, "a reduced schedule");
        let text = OPENED_RANGE.replace_all(&text, RANGE);
        let text = text.trim();
        if OTHER_TIME.iter().any(|pattern| pattern.is_match(text)) {
            return None;
        }
        if RESUMED.is_match(text) {
            let [day] = dates.as_slice() else {
                return None;
            };
            if day.kind == Kind::Holiday || day.first != day.last {
                return None;
            }
            if DISRUPTION.is_match(text) || PRESENT.is_match(text) {
                return None;
            }
            resumed.push(day.first);
            continue;
        }
        if is_title && GENERIC_TITLE.is_match(text) {
            continue;
        }
        if dates.is_empty() {
            undated.push(text.to_owned());
            continue;
        }
        // A date alone may be when the notice was posted.
        if !text.contains(|c: char| c.is_ascii_lowercase()) || ADMINISTRATIVE.is_match(text) {
            return None;
        }
        if !is_dated_state(text) || has_undated_change(text) {
            return None;
        }
        if is_title {
            is_title_dated = true;
        } else if !is_title_dated && FUTURE_TWICE.is_match(text) {
            return None;
        }
        is_service |= SERVICE.is_match(text);
        mentions.extend(dates);
    }
    // Under a dated title, what will happen is about those days. Otherwise it may be another change.
    let is_settled = undated.iter().all(|text| {
        !PRESENT.is_match(text)
            && if FUTURE.is_match(text) {
                is_title_dated
            } else {
                !DISRUPTION.is_match(text)
            }
    });
    let dated: Vec<&Mention> = mentions
        .iter()
        .filter(|day| day.kind != Kind::Holiday)
        .collect();
    let days = *dated.first()?;
    let agrees = mentions
        .iter()
        .all(|day| (day.first, day.last) == (days.first, days.last))
        && resumed.iter().all(|day| Some(*day) == days.last.succ_opt());
    // "1/2" may be half a mile.
    let is_date = dated
        .iter()
        .any(|day| day.kind == Kind::Worded || day.has_year);
    let is_near =
        dated.iter().any(|day| day.has_year) || (days.first - reference).num_days().abs() <= NEAR;
    let is_long_past = (reference - days.last).num_days() > NEAR;
    (is_service && is_settled && agrees && is_date && is_near && !is_long_past)
        .then_some((days.first, days.last))
}
