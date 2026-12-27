//! The labels image-categorizer-tauri keeps about every image: type, NSFW level, people, how much text.
//!
//! They live in `.image-categorizer-labels.db` beside the library, one row per image and field. Once a library
//! is sorted by type, that is all a viewer reads. The label file `.image-categorizer.json`, with its older single
//! category, only counts in a library that is not. This module also writes a label the user sets in a viewer.
//!
//! **Never treats "not known" as safe.** An image without a level reads as `not checked`.
//!
//! The same file in every viewer project: super-image-viewer, image-viewer-tauri, mind-palace-viewer. Change
//! them together. What is shown, blurred or hidden is decided in `media-filter.js`, also the same everywhere.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::Serialize;

pub const DB_FILE_NAME: &str = ".image-categorizer-labels.db";
/// What the categorizer writes as "decided by" for a label the user set here. It never changes such a label.
const BY_USER: &str = "hand";
/// Shown as the type of an image that has none yet.
pub const NO_TYPE: &str = "Not sorted yet";
/// How much people matter in a picture, from nobody to somebody it is about.
const PEOPLE: [&str; 4] = ["none", "background", "active", "in_focus"];
pub const LEVELS: [&str; 7] = ["guest safe", "safe", "suggestive", "nudity", "explicit", "unsure", "not checked"];

/// What a viewer needs to know about one image besides its type.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Label {
    /// One of [`LEVELS`].
    pub level: String,
    /// "low" or "high"; none if the text was never counted.
    pub text: Option<String>,
    /// "none", "background", "active" or "in_focus"; none if nobody has looked.
    pub people: Option<String>,
    /// The user said so, which goes before what the size of a face suggests.
    pub people_by_hand: bool,
    /// Height of the biggest face, in percent of the picture's.
    pub face: f32,
    pub streamer: bool,
    /// "low quality" or "previously pinned".
    pub mark: Option<String>,
    /// "credentials", "banking" or "identity" when the text shows such a thing; "none" = cleared by hand. Changes
    /// nothing for the user. A program that looks through images leaves these out unless it was asked for them.
    pub private: Option<String>,
}

impl Default for Label {
    fn default() -> Self {
        Self { level: "not checked".to_string(), text: None, people: None, people_by_hand: false, face: 0.0, streamer: false, mark: None, private: None }
    }
}

#[derive(Clone, Debug, Default)]
struct Row {
    kind: Option<String>,
    label: Label,
    has_level: bool,
}

/// All labels of one library.
#[derive(Debug, Default)]
pub struct Labels {
    rows: HashMap<String, Row>,
    /// The types in their order, once the new sorting is in use; empty before that.
    pub types: Vec<String>,
    /// A renamed, split off or put back type → the names its images were listed under before.
    pub came_from: HashMap<String, Vec<String>>,
}

fn database(root: &Path) -> PathBuf {
    root.join(DB_FILE_NAME)
}

fn open(root: &Path, flags: OpenFlags) -> Option<Connection> {
    let path = database(root);
    if !path.is_file() {
        return None;
    }
    let db = Connection::open_with_flags(path, flags | OpenFlags::SQLITE_OPEN_NO_MUTEX).ok()?;
    db.busy_timeout(Duration::from_secs(5)).ok()?;
    Some(db)
}

/// A number that goes up whenever a label changes. 0 = no database, or one from before it counted.
pub fn version(root: &Path) -> i64 {
    open(root, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .and_then(|db| {
            db.query_row("SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'labels-version'", [], |row| row.get(0)).optional().ok()?
        })
        .unwrap_or(0)
}

/// Reads every label. An unreadable database is an error, not an empty one: without levels everything would
/// have to count as not checked, and a viewer should say why.
pub fn load(root: &Path) -> Result<Labels, String> {
    if !database(root).is_file() {
        return Ok(Labels::default());
    }
    let db = open(root, OpenFlags::SQLITE_OPEN_READ_ONLY).ok_or("The image labels cannot be opened.")?;
    let failed = |error: rusqlite::Error| format!("The image labels cannot be read: {error}");
    let mut labels = Labels::default();
    let mut statement = db
        .prepare(
            "SELECT hash, field, value, decided_by FROM labels
             WHERE field IN ('type', 'level', 'text', 'people', 'face', 'streamer', 'mark', 'private') AND value IS NOT NULL",
        )
        .map_err(failed)?;
    let mut rows = statement.query([]).map_err(failed)?;
    while let Some(row) = rows.next().map_err(failed)? {
        let hash: String = row.get(0).map_err(failed)?;
        let field: String = row.get(1).map_err(failed)?;
        let value: String = row.get(2).map_err(failed)?;
        let entry = labels.rows.entry(hash).or_default();
        match field.as_str() {
            "type" => entry.kind = Some(value),
            "level" => {
                entry.has_level = true;
                entry.label.level = if LEVELS.contains(&value.as_str()) { value } else { "not checked".to_string() };
            }
            "text" => entry.label.text = Some(value),
            "people" => {
                entry.label.people = Some(value);
                entry.label.people_by_hand = row.get::<_, Option<String>>(3).map_err(failed)?.as_deref() == Some(BY_USER);
            }
            "face" => entry.label.face = value.parse().unwrap_or(0.0),
            "streamer" => entry.label.streamer = value == "yes",
            "private" => entry.label.private = Some(value),
            _ => entry.label.mark = Some(value),
        }
    }
    drop(rows);
    let in_use = db
        .query_row("SELECT value = 'yes' FROM meta WHERE key = 'sorting-in-use'", [], |row| row.get::<_, bool>(0))
        .optional()
        .map_err(failed)?
        .unwrap_or(false);
    if in_use {
        // The categorizer adds the second column when its list of types is first opened for changes.
        let mut statement = db
            .prepare("SELECT name, came_from FROM types ORDER BY place_in_list, name")
            .or_else(|_| db.prepare("SELECT name, NULL FROM types ORDER BY place_in_list, name"))
            .map_err(failed)?;
        let mut rows = statement.query([]).map_err(failed)?;
        while let Some(row) = rows.next().map_err(failed)? {
            let name: String = row.get(0).map_err(failed)?;
            let before: Option<String> = row.get(1).map_err(failed)?;
            let before: Vec<String> = before.and_then(|list| serde_json::from_str(&list).ok()).unwrap_or_default();
            if !before.is_empty() {
                labels.came_from.insert(name.clone(), before);
            }
            labels.types.push(name);
        }
        labels.types.push(NO_TYPE.to_string());
    }
    Ok(labels)
}

/// Whether the library is sorted by type, so that the older label file no longer counts.
pub fn in_use(root: &Path) -> bool {
    open(root, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .and_then(|db| {
            db.query_row("SELECT value = 'yes' FROM meta WHERE key = 'sorting-in-use'", [], |row| row.get(0)).optional().ok()?
        })
        .unwrap_or(false)
}

/// Where the categorizer last met each image, by hash: relative to the root, with forward slashes. Empty in a
/// store from before it wrote that down.
pub fn paths(root: &Path) -> HashMap<String, String> {
    let read = |db: Connection| -> rusqlite::Result<HashMap<String, String>> {
        let mut statement = db.prepare("SELECT hash, path FROM files")?;
        let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
        rows.collect()
    };
    open(root, OpenFlags::SQLITE_OPEN_READ_ONLY).and_then(|db| read(db).ok()).unwrap_or_default()
}

impl Labels {
    /// The type and labels of an image a library lists, or none if the categorizer has not met it.
    pub fn listed(&self, hash: Option<&str>, category: Option<&str>) -> Option<(String, Label)> {
        let known = if self.sorted() { hash.is_some_and(|hash| self.rows.contains_key(hash)) } else { category.is_some() };
        known.then(|| self.of(hash, category))
    }

    pub fn sorted(&self) -> bool {
        !self.types.is_empty()
    }

    /// The type an image is listed under, and its labels. `category` is what the older single list says; it
    /// counts for nothing once the library is sorted by type.
    pub fn of(&self, hash: Option<&str>, category: Option<&str>) -> (String, Label) {
        let row = hash.and_then(|hash| self.rows.get(hash));
        if self.sorted() {
            let kind = row.and_then(|row| row.kind.clone()).unwrap_or_else(|| NO_TYPE.to_string());
            return (kind, row.map(|row| row.label.clone()).unwrap_or_default());
        }
        let mut label = row.map(|row| row.label.clone()).unwrap_or_default();
        let filed_level = category.map(str::to_ascii_lowercase).filter(|name| matches!(name.as_str(), "explicit" | "nudity" | "suggestive" | "guest safe"));
        match (&filed_level, row.is_some_and(|row| row.has_level)) {
            (Some(level), false) => label.level = level.clone(),
            // No database at all: a library only the older categorizer has seen. Its other categories meant
            // that nothing was found.
            (None, false) if self.rows.is_empty() && category.is_some() => label.level = "safe".to_string(),
            _ => {}
        }
        // The level is a label of its own now, so the categories that only named one are no type.
        let kind = category.filter(|_| filed_level.is_none()).map(str::to_string);
        (kind.unwrap_or_else(|| NO_TYPE.to_string()), label)
    }

    /// The list to choose from: the new types, or the older categories without the ones that name a level.
    pub fn list(&self, categories: &[String]) -> Vec<String> {
        if self.sorted() {
            return self.types.clone();
        }
        categories
            .iter()
            .filter(|name| !matches!(name.to_ascii_lowercase().as_str(), "explicit" | "nudity" | "suggestive" | "guest safe"))
            .cloned()
            .collect()
    }
}

/// What a label was before it was set, for undoing: its value and what had decided it.
#[derive(Clone, Debug, PartialEq, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Before {
    pub value: Option<String>,
    pub decided_by: Option<String>,
}

/// Sets a label by the user's own hand, or puts one back (`undo`). It is written down in the history like any
/// other change, and the categorizer leaves it alone from then on.
pub fn set(root: &Path, app: &str, hash: &str, field: &str, value: &str, undo: Option<&Before>) -> Result<Before, String> {
    if !matches!(field, "level" | "type" | "mark" | "people") {
        return Err(format!("\"{field}\" cannot be set here."));
    }
    if field == "level" && !LEVELS.contains(&value) && undo.is_none() {
        return Err(format!("There is no NSFW level \"{value}\"."));
    }
    if field == "people" && !PEOPLE.contains(&value) && undo.is_none() {
        return Err(format!("There is no people level \"{value}\"."));
    }
    if field == "mark" && !matches!(value, "low quality" | "previously pinned") && undo.is_none() {
        return Err(format!("There is no mark \"{value}\"."));
    }
    let failed = |error: rusqlite::Error| format!("The label could not be saved: {error}");
    let mut db = open(root, OpenFlags::SQLITE_OPEN_READ_WRITE)
        .ok_or("This library has no label store yet. Open it in Image Categorizer once.")?;
    let write = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(failed)?;
    let before = write
        .query_row("SELECT value, decided_by FROM labels WHERE hash = ?1 AND field = ?2", params![hash, field], |row| {
            Ok(Before { value: row.get(0)?, decided_by: row.get(1)? })
        })
        .optional()
        .map_err(failed)?
        .unwrap_or(Before { value: None, decided_by: None });
    let (value, by) = match undo {
        Some(undo) => (undo.value.clone(), undo.decided_by.clone()),
        None => (Some(value.to_string()), Some(BY_USER.to_string())),
    };
    let now = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
    write
        .execute(
            &format!("INSERT INTO labels VALUES (?1, ?2, ?3, ?4, {now}) ON CONFLICT(hash, field) DO UPDATE SET value = excluded.value, decided_by = excluded.decided_by, at = excluded.at"),
            params![hash, field, value, by],
        )
        .map_err(failed)?;
    write
        .execute(
            &format!("INSERT INTO changes (at, source, hash, field, old, old_by, new, new_by) VALUES ({now}, ?1, ?2, ?3, ?4, ?5, ?6, ?7)"),
            params![app, hash, field, before.value, before.decided_by, value, by],
        )
        .map_err(failed)?;
    write.execute("DELETE FROM held WHERE hash = ?1 AND field = ?2", params![hash, field]).map_err(failed)?;
    write
        .execute("INSERT INTO meta VALUES ('labels-version', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1", [])
        .map_err(failed)?;
    write.commit().map_err(failed)?;
    Ok(before)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn library(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("media-labels-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        Connection::open(database(&root))
            .unwrap()
            .execute_batch(
                "CREATE TABLE labels (hash TEXT NOT NULL, field TEXT NOT NULL, value TEXT, decided_by TEXT, at TEXT NOT NULL, PRIMARY KEY (hash, field)) WITHOUT ROWID;
                 CREATE TABLE changes (id INTEGER PRIMARY KEY, at TEXT NOT NULL, source TEXT NOT NULL, hash TEXT NOT NULL, field TEXT NOT NULL, old TEXT, old_by TEXT, new TEXT, new_by TEXT);
                 CREATE TABLE held (hash TEXT NOT NULL, field TEXT NOT NULL, value TEXT, decided_by TEXT, at TEXT NOT NULL, PRIMARY KEY (hash, field)) WITHOUT ROWID;
                 CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
                 CREATE TABLE types (name TEXT PRIMARY KEY, covers TEXT, topic TEXT, place_in_list INTEGER) WITHOUT ROWID;
                 INSERT INTO types VALUES ('K-pop', '', '', 1), ('Gaming', '', '', 0);
                 INSERT INTO labels VALUES ('a', 'level', 'suggestive', 'rating', ''), ('a', 'type', 'K-pop', 'sort', ''), ('a', 'face', '31.5', 'detector', ''),
                    ('b', 'level', 'safe', 'rating', ''), ('b', 'private', 'banking', 'model', ''), ('b', 'people', 'in_focus', 'sort', '');",
            )
            .unwrap();
        root
    }

    #[test]
    fn unknown_is_never_safe() {
        let root = library("unknown");
        let labels = load(&root).unwrap();
        assert_eq!(labels.of(None, None).1.level, "not checked");
        assert_eq!((labels.of(Some("a"), None).1.private, labels.of(Some("b"), None).1.private.as_deref()), (None, Some("banking")));
        assert_eq!(labels.of(Some("nobody"), Some("Low Text")).1.level, "not checked");
        assert_eq!(labels.of(Some("nobody"), Some("Explicit")).1.level, "explicit", "the older category still counts");
        let older = Labels::default();
        assert_eq!(older.of(Some("x"), Some("Low Text")).1.level, "safe");
        assert_eq!(older.of(Some("x"), None).1.level, "not checked");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn types_replace_the_categories_only_once_they_are_in_use() {
        let root = library("types");
        let labels = load(&root).unwrap();
        let old = ["Low Text".to_string(), "Explicit".to_string(), "K-pop".to_string()];
        assert_eq!(labels.of(Some("a"), Some("Low Text")).0, "Low Text");
        assert_eq!(labels.of(Some("a"), Some("Explicit")).0, NO_TYPE);
        assert_eq!(labels.list(&old), ["Low Text", "K-pop"]);
        assert!(labels.listed(Some("a"), Some("Low Text")).is_some() && labels.listed(Some("a"), None).is_none());
        assert!(!in_use(&root) && labels.came_from.is_empty());
        Connection::open(database(&root)).unwrap().execute("INSERT INTO meta VALUES ('sorting-in-use', 'yes')", []).unwrap();
        let labels = load(&root).unwrap();
        let (kind, label) = labels.of(Some("a"), Some("Low Text"));
        assert_eq!((kind.as_str(), label.level.as_str(), label.face), ("K-pop", "suggestive", 31.5));
        assert_eq!(labels.of(Some("b"), Some("Mosaic")).0, NO_TYPE, "the older category counts for nothing now");
        assert_eq!(labels.of(Some("nobody"), Some("Explicit")).1.level, "not checked");
        assert!(labels.listed(Some("b"), None).is_some() && labels.listed(Some("nobody"), Some("Low Text")).is_none());
        assert!(in_use(&root));
        assert_eq!(labels.list(&old), ["Gaming", "K-pop", NO_TYPE]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn what_a_type_was_called_before_and_where_images_are_is_read_when_it_is_there() {
        let root = library("before");
        assert!(paths(&root).is_empty());
        Connection::open(database(&root))
            .unwrap()
            .execute_batch(
                "INSERT INTO meta VALUES ('sorting-in-use', 'yes');
                 ALTER TABLE types ADD COLUMN came_from TEXT;
                 UPDATE types SET name = 'Games', came_from = '[\"Gaming\"]' WHERE name = 'Gaming';
                 CREATE TABLE files (hash TEXT PRIMARY KEY, path TEXT NOT NULL) WITHOUT ROWID;
                 INSERT INTO files VALUES ('a', 'x/a.png');",
            )
            .unwrap();
        let labels = load(&root).unwrap();
        assert_eq!((labels.types[0].as_str(), &labels.came_from["Games"]), ("Games", &vec!["Gaming".to_string()]));
        assert_eq!(paths(&root)["a"], "x/a.png");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn how_much_people_matter_can_be_set_by_hand() {
        let root = library("people");
        let people = |hash: &str| {
            let label = load(&root).unwrap().of(Some(hash), None).1;
            (label.people, label.people_by_hand)
        };
        let before = set(&root, "test", "b", "people", "background", None).unwrap();
        assert_eq!(people("b"), (Some("background".to_string()), true));
        set(&root, "test", "b", "people", "", Some(&before)).unwrap();
        assert_eq!(people("b"), (Some("in_focus".to_string()), false));
        // One nobody had looked at yet, and back to that.
        let before = set(&root, "test", "a", "people", "none", None).unwrap();
        set(&root, "test", "a", "people", "", Some(&before)).unwrap();
        assert_eq!(people("a"), (None, false));
        assert!(set(&root, "test", "b", "people", "many", None).is_err());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_label_set_by_hand_is_written_down_counted_and_can_be_undone() {
        let root = library("set");
        assert_eq!(version(&root), 0);
        let before = set(&root, "test", "b", "level", "explicit", None).unwrap();
        assert_eq!(before, Before { value: Some("safe".into()), decided_by: Some("rating".into()) });
        assert_eq!((version(&root), load(&root).unwrap().of(Some("b"), None).1.level.as_str()), (1, "explicit"));
        set(&root, "test", "b", "level", "", Some(&before)).unwrap();
        let db = Connection::open(database(&root)).unwrap();
        let now: (String, String) =
            db.query_row("SELECT value, decided_by FROM labels WHERE hash = 'b' AND field = 'level'", [], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
        assert_eq!(now, ("safe".to_string(), "rating".to_string()));
        assert_eq!(db.query_row("SELECT COUNT(*) FROM changes", [], |row| row.get::<_, i64>(0)).unwrap(), 2);
        assert!(set(&root, "test", "b", "level", "harmless", None).is_err());
        assert!(set(&root, "test", "b", "title", "x", None).is_err());
        drop(db);
        let _ = std::fs::remove_dir_all(&root);
    }
}
