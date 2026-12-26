'use strict';

// Which images may be on screen, and how: shown, blurred or not at all. Pure functions over the labels
// `media_labels.rs` hands out, no DOM. The same file in every viewer project (super-image-viewer,
// image-viewer-tauri, mind-palace-viewer): change them together, and run `node --test tools/media-filter.test.mjs`.
//
// The filters never change what an image is filed under. NSFW levels are set one by one: nothing means "this
// and everything above it".
globalThis.mediaFilter = (() => {
  const LEVELS = [
    ['guest safe', 'Guest safe'],
    ['safe', 'Safe'],
    ['suggestive', 'Suggestive'],
    ['nudity', 'Nudity'],
    ['explicit', 'Explicit'],
    ['unsure', 'Unsure'],
    ['not checked', 'Not fully checked'],
  ];
  const levels = (guest, safe, suggestive, nudity, explicit, unsure, unchecked) => ({
    'guest safe': guest, safe, suggestive, nudity, explicit, unsure, 'not checked': unchecked,
  });
  const PRESETS = [
    ['Guest safe', levels('show', 'hide', 'hide', 'hide', 'hide', 'hide', 'hide')],
    ['Safe', levels('show', 'show', 'hide', 'hide', 'hide', 'hide', 'blur')],
    ['Blurred', levels('show', 'show', 'blur', 'blur', 'blur', 'blur', 'blur')],
    ['Everything', levels('show', 'show', 'show', 'show', 'show', 'show', 'show')],
    ['Only NSFW', levels('hide', 'hide', 'show', 'show', 'show', 'hide', 'hide')],
  ];
  // How much people may matter in a picture: the strongest part they may play and still be shown.
  const PEOPLE = [
    ['all', 'Everyone', 3],
    ['focus', 'Nobody in focus', 2],
    ['active', 'Only in the background', 1],
    ['any', 'Nobody at all', 0],
  ];
  // What a picture's own people level can be.
  const PEOPLE_LEVELS = [
    ['none', 'Nobody'],
    ['background', 'In the background'],
    ['active', 'Active, not in focus'],
    ['in_focus', 'In focus'],
  ];
  const PEOPLE_RANK = { none: 0, background: 1, active: 2, in_focus: 3 };
  const DEFAULT_VIEW = {
    levels: PRESETS[1][1],
    people: 'all',
    // A face at least this tall (percent of the picture) counts as a person in focus, whatever the words say.
    face: 10,
    streamers: 'show',
    text: 'any',
    marks: 'hide',
  };

  const choice = (value, allowed, fallback) => (allowed.includes(value) ? value : fallback);

  // A saved view, with anything missing or unknown put to its default. An unknown level setting never becomes
  // "show".
  function normalize(view) {
    const source = view && typeof view === 'object' ? view : {};
    const given = source.levels && typeof source.levels === 'object' ? source.levels : {};
    const face = Number(source.face);
    return {
      levels: Object.fromEntries(LEVELS.map(([key]) => [key, choice(given[key], ['show', 'blur', 'hide'], DEFAULT_VIEW.levels[key])])),
      people: choice(source.people, PEOPLE.map(entry => entry[0]), DEFAULT_VIEW.people),
      face: Number.isFinite(face) && source.face !== null ? Math.max(0, Math.min(100, Math.round(face))) : DEFAULT_VIEW.face,
      streamers: choice(source.streamers, ['show', 'hide'], DEFAULT_VIEW.streamers),
      text: choice(source.text, ['any', 'low', 'high'], DEFAULT_VIEW.text),
      marks: choice(source.marks, ['show', 'hide'], DEFAULT_VIEW.marks),
    };
  }

  const levelOf = image => (image && LEVELS.some(([key]) => key === image.level) ? image.level : 'not checked');

  // The NSFW level alone: 'show', 'blur' or 'hide'.
  const byLevel = (image, view) => view.levels[levelOf(image)] || 'hide';

  function tooManyPeople(image, view) {
    if (view.people === 'all') return false;
    const most = PEOPLE.find(entry => entry[0] === view.people)[2];
    const rank = PEOPLE_RANK[image.people];
    if (rank !== undefined && rank > most) return true;
    // Set by the user, who has seen the picture: the face has no say any more.
    if (rank !== undefined && image.peopleByHand) return false;
    // The face size speaks where the words do not settle it. Someone in the background, a poster or a small
    // thumbnail is no person in focus however well its face was found. Beside a streamer, `face` and `people`
    // speak of the others in the picture; the streamer's own face is left out of them already.
    const settled = image.people === 'none' || image.people === 'background';
    return view.face > 0 && image.face >= view.face && !(settled && most > 0);
  }

  // `random`: the board draws at random from the whole library, so an image that is not fully checked is left
  // out instead of filling the board with blurred tiles.
  function decide(image, view, { random = false } = {}) {
    const shown = byLevel(image, view);
    if (shown === 'hide') return 'hide';
    if (random && shown === 'blur' && levelOf(image) === 'not checked') return 'hide';
    if (view.text !== 'any' && image.text && image.text !== view.text) return 'hide';
    if (view.marks === 'hide' && image.mark) return 'hide';
    if (view.streamers === 'hide' && image.streamer) return 'hide';
    if (tooManyPeople(image, view)) return 'hide';
    return shown;
  }

  // The preset the levels match, or null.
  function presetOf(view) {
    const found = PRESETS.find(([, preset]) => LEVELS.every(([key]) => preset[key] === view.levels[key]));
    return found ? found[0] : null;
  }

  // A view with some of it changed; `levels` may name only the levels that change.
  const change = (view, changes) => normalize({ ...view, ...changes, levels: { ...view.levels, ...changes.levels } });

  // What was ticked among the older categories, for the list of types that replaces them. Low Text and High Text
  // meant every kind of picture with little or a lot of text, except the kinds that had a category of their own.
  // `text` is null when that does not limit anything.
  function carryOver(ticked, types) {
    const had = new Set(ticked);
    const low = had.has('Low Text');
    const high = had.has('High Text');
    const own = { 'K-pop': 'K-pop', 'Video Feeds': 'Mosaic' };
    return {
      names: had.size ? types.filter(name => (own[name] ? had.has(own[name]) : low || high)) : [],
      text: low === high ? null : low ? 'low' : 'high',
    };
  }

  // The ticked types after the list of types changed: a renamed type stays ticked, one split off another is
  // ticked if that one was, and one that is new altogether is ticked. `known` is the list as last seen,
  // `cameFrom` the names a type's images were listed under before.
  function followTypes(ticked, known, types, cameFrom = {}) {
    const [had, seen] = [new Set(ticked), new Set(known)];
    return types.filter(name => {
      if (seen.has(name)) return had.has(name);
      const before = (cameFrom[name] || []).filter(other => seen.has(other));
      return before.length ? before.some(other => had.has(other)) : true;
    });
  }

  return { LEVELS, PRESETS, PEOPLE, PEOPLE_LEVELS, DEFAULT_VIEW, normalize, change, carryOver, followTypes, levelOf, byLevel, decide, presetOf };
})();
