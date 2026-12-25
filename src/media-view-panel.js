'use strict';

// The View panel: what is shown, blurred or hidden, set by the rules in media-filter.js. The same file in every
// viewer project, like that one; each passes in the class names its own styles use.
globalThis.mediaViewPanel = (() => {
  const { LEVELS, PRESETS, PEOPLE, normalize, presetOf } = globalThis.mediaFilter;

  const faceLimit = percent => (percent ? `${percent}% of the height` : 'off');

  // The button's text. Says when the level is not the only thing leaving images out.
  function summary(view) {
    return [
      `View: ${presetOf(view) || 'Custom'}`,
      view.people !== 'all' && PEOPLE.find(entry => entry[0] === view.people)[1].toLowerCase(),
      view.streamers === 'hide' && 'no streamers',
      view.text !== 'any' && (view.text === 'low' ? 'little text' : 'a lot of text'),
    ].filter(Boolean).join(' · ');
  }

  // Fills `container`. `onChange` gets the changed part of the view; `onSave` is the "open with this" button.
  // `canBlur: false` for a viewer that has no way to blur: there, blurred means left out.
  function create(container, { classes = {}, onChange, onSave, canBlur = true }) {
    const make = (tag, className, text) => {
      const element = document.createElement(tag);
      if (className) element.className = className;
      if (text !== undefined) element.textContent = text;
      return element;
    };
    const row = (parent, label, control) => {
      const line = make('label', classes.row);
      line.append(make('span', '', label), control);
      parent.append(line);
      return control;
    };
    const select = options => {
      const element = make('select', classes.select);
      for (const [value, label] of options) element.append(new Option(label, value));
      return element;
    };
    const check = () => Object.assign(document.createElement('input'), { type: 'checkbox' });
    const group = title => {
      const element = make('div', classes.group);
      element.append(make('div', classes.title, title));
      container.append(element);
      return element;
    };

    const levels = group('NSFW levels');
    const presets = make('div', 'media-view-presets');
    presets.setAttribute('role', 'group');
    presets.setAttribute('aria-label', 'Presets');
    for (const [name, values] of PRESETS) {
      if (!canBlur && name === 'Blurred') continue;
      const button = make('button', classes.preset, name);
      button.type = 'button';
      button.dataset.preset = name;
      button.addEventListener('click', () => onChange({ levels: values }));
      presets.append(button);
    }
    levels.append(presets);
    const choices = [['show', 'Show'], ...(canBlur ? [['blur', 'Blur']] : []), ['hide', 'Hide']];
    for (const [key, label] of LEVELS) {
      const choice = row(levels, label, select(choices));
      choice.dataset.level = key;
      choice.addEventListener('change', () => onChange({ levels: { [key]: choice.value } }));
    }

    const persons = group('People');
    const people = row(persons, 'Show', select(PEOPLE));
    people.addEventListener('change', () => onChange({ people: people.value }));
    const faceValue = row(persons, 'In focus from a face of', make('span'));
    const face = Object.assign(document.createElement('input'), { type: 'range', min: 0, max: 60, step: 1 });
    face.setAttribute('aria-label', 'Face height that counts as in focus');
    face.className = 'media-view-range';
    face.addEventListener('input', () => { faceValue.textContent = faceLimit(Number(face.value)); });
    face.addEventListener('change', () => onChange({ face: Number(face.value) }));
    persons.append(face);
    const streamers = row(persons, 'Streamers in a small frame', check());
    streamers.addEventListener('change', () => onChange({ streamers: streamers.checked ? 'show' : 'hide' }));

    const other = group('Other');
    const text = row(other, 'Text in the picture', select([['any', 'Any amount'], ['low', 'Little'], ['high', 'A lot']]));
    text.addEventListener('change', () => onChange({ text: text.value }));
    const marks = row(other, 'Low quality and previously pinned', check());
    marks.addEventListener('change', () => onChange({ marks: marks.checked ? 'show' : 'hide' }));

    const save = make('button', classes.button, 'Always open with this view');
    save.type = 'button';
    save.addEventListener('click', onSave);
    container.append(save);

    // `saved` = the view windows open with.
    function sync(view, saved) {
      const preset = presetOf(view);
      for (const button of presets.children) {
        const on = button.dataset.preset === preset;
        button.classList.toggle('active', on);
        button.setAttribute('aria-pressed', String(on));
      }
      for (const choice of levels.querySelectorAll('select')) {
        const value = view.levels[choice.dataset.level];
        choice.value = value === 'blur' && !canBlur ? 'hide' : value;
      }
      people.value = view.people;
      face.value = view.face;
      face.disabled = view.people === 'all';
      faceValue.textContent = faceLimit(view.face);
      streamers.checked = view.streamers === 'show';
      text.value = view.text;
      marks.checked = view.marks === 'show';
      save.disabled = JSON.stringify(normalize(saved)) === JSON.stringify(normalize(view));
    }
    return { sync };
  }

  return { create, summary };
})();
