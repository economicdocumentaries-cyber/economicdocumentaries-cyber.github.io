// Hash router and the pages around the exam (SPEC 2, 4.1–4.5, 11): homepage
// with its class tabs, setup, results, and saved questions. Group study's pages are in
// group.js. Routes use #/ links because GitHub Pages has no server-side routing.
import { SITE_NAME } from './config.js';
import { h, fill, modal, toast, store, siteHeader, siteFooter, fmtClock, fmtDate, icon, onSwipe, phone, homeSkeleton, heartbeat, keepPage } from './util.js';
import { typeLabel, QUESTION_TYPES, keyResponse } from './items.js';
import { loadOverview, loadSomeSets, nextExam, sameExam } from './sets.js';
import {
  examView, reviewView, startExam, resumeExam, activeExam, discardExam, lastAttempt, setHistory, lastSeen, lastMissed,
  DEFAULT_SETTINGS, PRESETS, presetMatches, chooseQuestions, timeLimitMs, fullscreenAvailable, examCount, practiceCount, countsForBest,
  questionArea, questionParts, feedbackPanel,
} from './exam.js';
import { savedSets, savedCount, setSaved, forgetSet, saveButton } from './saved.js';
import { sample } from './vary.js';
import { groupView, hostView, liveBanner } from './group.js';
import { watchUploadedGuides, downloadButton, guideFileName, formatSize } from './study-guides.js';
import { withChanges, cachedChanges, watchChanges, currentChanges } from './set-changes.js';
import { arrange, newestSet, newestGuide, guideKey, cachedOrder, watchOrder } from './order.js';
import { hostSignedIn, HOST_HINT } from './firebase.js';
import { watchOpenDebriefs, debriefCards, debriefPage } from './debriefs.js';
import { trackPage, track, countThisBrowser, thisBrowserCounts } from './analytics.js';
import { feedbackButton, feedbackLine } from './feedback.js';
import { searchView, searchBox } from './search.js';

const app = document.getElementById('app');

// ---------- shared ----------

function page(main) {
  const footer = siteFooter();
  const line = feedbackLine(); // anonymous feedback (SPEC 11.12)
  if (line) footer.querySelector('.wrap')?.prepend(line);
  const el = h('div.page', siteHeader(), main, footer);
  // The host's "Student view" (SPEC 11.4): the host sees the pages exactly as
  // students do, plus a button back to the host console. Students never see it.
  if (store.get(HOST_HINT)) {
    hostSignedIn().then(yes => {
      if (yes && el.isConnected) el.append(h('a.host-pill', { href: '#/host' }, '← Back to host view'));
    });
  }
  return el;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const minutesText = ms => plural(Math.round(ms / 60000), 'minute');

// Starts an exam from a click. Starting a new exam ends the one in progress,
// so ask first. Without that question, full screen is requested right away,
// while the click still counts. onStart() runs once the exam has started.
// scope: see startExam().
function begin(set, settings, onStart, scope = null) {
  const go = () => startExam(set, settings, scope) && onStart?.();
  const active = activeExam();
  if (!active) return go();
  modal({
    title: 'Start a New Exam?',
    message: `You have an exam in progress (${active.title}). Starting a new one ends it, and its answers will not be scored.`,
    buttons: [{ label: 'Cancel', value: 'cancel', accent: true }, { label: 'Start new exam', value: 'start' }],
  }).then(choice => {
    if (choice === 'start') go();
  });
}

// The usage stats for an exam started on the setup page: "exam-start", and
// "settings-changed" with each setting that differs from the mode the student
// chose (README "Usage stats"). count: the number of questions that mode gives.
function trackStart(set, s, chosen, count, topicCount, typeCount) {
  const base = { ...DEFAULT_SETTINGS, count, ...PRESETS[chosen] };
  const on = v => (v ? 'on' : 'off');
  const changes = [];
  const differs = key => JSON.stringify(s[key] ?? null) !== JSON.stringify(base[key] ?? null);
  if (differs('reveal')) changes.push(['answers', s.reveal === 'each' ? 'after each question' : 'at the end']);
  if (differs('navigation')) changes.push(['navigation', s.navigation === 'back' ? 'going back' : 'continue only']);
  if (differs('timer') || (s.timer === 'custom' && differs('minutes'))) changes.push(['timer', s.timer === 'custom' ? `${s.minutes} minutes` : s.timer]);
  if (differs('count')) changes.push(['questions', s.count ?? 'all']);
  if (s.topics) changes.push(['topics', `${s.topics.length} of ${topicCount}`]);
  if (s.types) changes.push(['types', `${s.types.length} of ${typeCount}`]);
  for (const [key, name] of [['shuffleQuestions', 'shuffle-questions'], ['shuffleChoices', 'shuffle-choices'], ['fullscreen', 'full-screen'], ['calculator', 'calculator']]) {
    if (differs(key)) changes.push([name, on(s[key])]);
  }
  if (differs('textSize')) changes.push(['text-size', s.textSize]);
  const where = { set: set.id, class: set.course ?? 'other' };
  track('exam-start', { ...where, mode: s.preset, customized: changes.length ? 'yes' : 'no', questions: chooseQuestions(set, { ...s, shuffleQuestions: false }).length });
  if (changes.length) track('settings-changed', { ...where, ...Object.fromEntries(changes) });
}

// "Retake missed questions": only the questions without full points, with the
// same settings as before.
async function retakeMissed(set, ids, settings) {
  if (set.light) { // the homepage's outline of the set (sets/summary.json): get its questions
    const [loaded, changes] = await Promise.all([loadSomeSets([set.id]), currentChanges()]);
    set = withChanges(loaded.sets, changes, loaded.courses).find(s => s.id === set.id);
    if (!set) return;
  }
  const known = new Set(set.questions.map(q => q.id));
  const only = ids.filter(id => known.has(id));
  if (only.length) {
    begin(set, { ...DEFAULT_SETTINGS, ...settings, only, count: null, topics: null, types: null },
      () => track('retake-missed', { set: set.id, class: set.course ?? 'other', questions: only.length }));
  }
}

// Time left on a saved exam, counting a pause that may have run out while away.
function timeLeft(st, now = Date.now()) {
  if (!st.deadline) return null;
  if (!st.pausedAt) return st.deadline - now;
  return st.deadline + Math.min(now - st.pausedAt, st.pauseLeftMs) - now;
}

// ---------- homepage (SPEC 4.1, 4.4, 4.5, 11) ----------

// #/ and #/class/<code>: the class tabs, or one list when there's no class list.
async function homeView(root, { args, isCurrent }) {
  document.title = SITE_NAME;
  const main = h('main.wrap.home', homeSkeleton()); // the page's shape while the sets load (SPEC 11.13)
  onSwipe(main, way => main.querySelector('.classes')?.swipe(way)); // phones: change class (SPEC 11.8)
  root.replaceChildren(page(main));
  root.querySelector('.topbar-inner')?.append(searchBox().form); // search both classes, even while the sets load (SPEC 11.14)
  const { sets, courses, guides, problems } = await loadOverview(); // an outline of each set, not its questions
  if (!isCurrent()) return;
  const live = liveBanner(); // "Group study is live" (SPEC 6.4), when Firebase is set up
  const lists = h('div.home-lists');
  let groups = null, single = null, uploaded = [], debriefs = [], painted = null;
  let changes = cachedChanges();
  let order = cachedOrder();

  // The sets with the host's changes (SPEC 11.3), in the host's order (SPEC
  // 11.4): the ones last seen on this browser at first, then Firebase's, and
  // again after every change.
  function paint() {
    const key = JSON.stringify([changes, order]);
    if (key === painted) return;
    painted = key;
    const visible = withChanges(sets, changes, courses).filter(s => !s.hidden);
    groups = classGroups(courses, visible, guides);
    single = groups ? null : { key: 'other', course: null, sets: visible, guides, allClasses: true }; // the one list without a class list
    for (const g of groups ?? [single]) g.order = order[g.key] ?? {};
    const tab = /^#\/class\/([^/]+)/.exec(location.hash)?.[1]; // the tab showing now, after a repaint too
    fill(lists, groups ? classTabs(groups, tab ? decodeURIComponent(tab) : args[0], place)
      : homeLists(single, problems.length ? 'No question sets can be shown right now.' : 'There are no question sets yet.'));
    if (!groups) place(null);
    (groups ?? [single]).forEach(g => {
      g.paintGuides(uploaded);
      g.paintDebriefs(debriefs);
    });
  }

  // The top of the page follows the landing page mock-up (SPEC 11.11): the title is for screen readers only, Saved
  // questions (SPEC 11.7) is a pill in the header's corner, and what the student was doing comes as a row of cards
  // under the next exam's card (or at the top of a class's lists).
  const saved = savedCount();
  if (saved) {
    root.querySelector('.topbar-inner')?.append(h('p.home-saved',
      h('a.saved-pill', { href: '#/saved', 'aria-label': `Saved questions (${saved})` }, icon('bookmark'), `Saved (${saved})`)));
  }
  const corner = feedbackButton(); // the homepage's Feedback button (SPEC 11.12)
  if (corner) root.querySelector('.page')?.append(corner);
  const cont = continueRow();
  function place(panel) {
    if (!cont) return;
    const hero = panel?.querySelector(':scope > .next-exam');
    if (hero) hero.after(cont);
    else if (panel) panel.prepend(cont);
    else lists.prepend(cont);
  }
  fill(main,
    h('h1.page-title.sr-only', 'Practice exams and study guides'),
    live.el,
    lists,
    problems.length ? problemsPanel(problems) : null);
  paint();
  const stopChanges = watchChanges(c => {
    changes = c;
    paint();
  });
  const stopOrder = watchOrder(o => {
    order = o;
    paint();
  });
  // Guides the host uploads (SPEC 11.2) come from Firebase, and appear as soon as they're added.
  const stopGuides = watchUploadedGuides(courses, list => {
    uploaded = list;
    (groups ?? [single]).forEach(g => g.paintGuides(list));
  });
  // An open debrief after a real exam (SPEC 11.10) shows as a card at the top of its class's tab.
  const stopDebriefs = watchOpenDebriefs(list => {
    debriefs = list;
    (groups ?? [single]).forEach(g => g.paintDebriefs(list));
  });
  return () => {
    live.stop();
    stopChanges();
    stopOrder();
    stopGuides();
    stopDebriefs();
  };
}

// The class tab chosen during this visit (sessionStorage, so it lasts until the browser tab is closed): a new visit
// opens the class whose exam comes next, and the student's choice holds while they move around the site
// (the owner's choice, 2026-11-12).
const VISIT_KEY = 'pe.classThisVisit';
const visitClass = {
  get() {
    try { return sessionStorage.getItem(VISIT_KEY); } catch { return null; }
  },
  set(key) {
    try { sessionStorage.setItem(VISIT_KEY, key); } catch { /* storage blocked: the next exam's class opens instead */ }
  },
};
const classLink = key => `#/class/${encodeURIComponent(key)}`;

// The homepage tabs: one per class in sets/courses.json, in that order, then
// "Other" for sets without a class. null when there's no class list.
function classGroups(courses, sets, guides) {
  if (!courses.length) return null;
  const groups = courses.map(course => ({
    key: course.code, course, sets: sets.filter(s => s.course === course.code), guides: guides.filter(g => g.course === course.code),
  }));
  const other = sets.filter(s => !s.course);
  if (other.length) groups.push({ key: 'other', course: null, sets: other, guides: [] });
  return groups;
}

// A class's practice exams, then its study guides (SPEC 11), each in the
// host's order, newest first otherwise (SPEC 11.4): the published guides, and
// the ones the host uploaded (SPEC 11.2), which group.paintGuides(uploaded)
// adds when they arrive. Other never has study guides; the no-classes list
// shows them only when there are some.
function homeLists(group, noSets) {
  // A class whose next exam is in the class list, with a set or guide for it, gets that exam first (SPEC 11.11).
  const next = group.course ? nextExam(group.course) : null;
  if (next && [...group.sets, ...group.guides].some(x => sameExam(x.exam, next.exam))) return examLists(group, next);
  const sets = arrange(group.sets, s => s.id, group.order?.sets, newestSet); // the host's order (SPEC 11.4)
  const saved = savedCount();
  const exams = h('section.home-section',
    h('div.section-head',
      h('h2.section-title', 'Practice exams'),
      // Phones (SPEC 11.8): the Saved questions link, small, beside the heading.
      saved ? h('a.saved-chip', { href: '#/saved' }, icon('bookmark'), `Saved (${saved})`) : null),
    sets.length ? h('ul.set-list', sets.map(setRow)) : h('p.empty-note', noSets));
  group.paintGuides = () => {};
  group.paintDebriefs = () => {};
  if (!group.course && !group.allClasses) return exams;
  // A debrief after a real exam (SPEC 11.10), while the host has it open.
  const debriefBox = h('div.debrief-cards');
  group.paintDebriefs = (open = []) => fill(debriefBox, debriefCards(open.filter(d => group.allClasses || d.course === group.course.code)));
  const list = h('ul.set-list');
  const empty = h('p.empty-note', 'No study guides for this class yet.');
  const guides = h('section.home-section', h('h2.section-title', 'Study guides'), list, empty);
  group.paintGuides = (uploaded = []) => {
    const all = arrange([...group.guides, ...uploaded.filter(g => !group.course || g.course === group.course.code)], guideKey, group.order?.guides, newestGuide);
    fill(list, all.map(guideRow));
    list.hidden = !all.length;
    empty.hidden = !!all.length;
    guides.hidden = !group.course && !all.length;
  };
  group.paintGuides();
  return [debriefBox, exams, guides];
}

// ---------- the next exam first (SPEC 11.11, the owner's choice of landing page, 2026-11-05) ----------

// A topic set as a card (SPEC 11.11): its week or class, from the start of its description ("Week 11: …",
// "Class 17 practice: …"), as a tag above the title, and the rest of the description below it.
function topicCard(set) {
  const row = setRow(set);
  const m = /^(Week \d+|Class \d+)\b[^:]{0,30}:\s*/i.exec(set.description ?? '');
  if (m) {
    const desc = row.querySelector('.set-desc');
    if (desc) desc.textContent = desc.textContent.slice(m[0].length).replace(/^./, c => c.toUpperCase());
    row.querySelector('.set-info')?.prepend(h('p.set-week', h('span.tag', m[1])));
  }
  return row;
}

// The next exam first: a card with the ways to study for it, its
// topic sets, and its study guides; earlier exams fold away below. The host's
// order (SPEC 11.4) holds within each part.
function examLists(group, next) {
  const key = group.key.replace(/[^\w-]/g, '');
  const sets = arrange(group.sets, s => s.id, group.order?.sets, newestSet);
  const current = sets.filter(s => sameExam(s.exam, next.exam));
  const practice = current.find(s => /practice-exam|mock-exam/i.test(s.id)) ?? null;
  const topics = current.filter(s => s !== practice);
  const earlierSets = sets.filter(s => !sameExam(s.exam, next.exam));
  const goTo = target => () => {
    target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    target.querySelector('h2')?.focus({ preventScroll: true });
  };

  const saved = savedCount();
  const topicsBox = h('section.home-section.exam-topics', { 'aria-labelledby': `topics-${key}` },
    h('div.section-head',
      h('h2.section-title', { id: `topics-${key}`, tabIndex: -1 }, 'Practice one topic'),
      saved ? h('a.saved-chip', { href: '#/saved' }, icon('bookmark'), `Saved (${saved})`) : null),
    topics.length ? h('ul.set-list.set-grid', topics.map(topicCard))
      : h('p.empty-note', `Question sets for ${next.exam} appear here as the classes happen.`));
  const guideList = h('ul.set-list');
  const noGuides = h('p.empty-note', `Study guides for ${next.exam} appear here when they're ready.`);
  const guidesBox = h('section.home-section.exam-guides', { 'aria-labelledby': `guides-${key}` },
    h('h2.section-title', { id: `guides-${key}`, tabIndex: -1 }, `Study guides for ${next.exam}`), guideList, noGuides);
  const arrow = sign => h('span.btn-arrow', { 'aria-hidden': 'true' }, sign);
  const guidesLabel = h('span', 'Study guides');
  const guidesButton = h('button.btn', { type: 'button', onclick: goTo(guidesBox) }, guidesLabel, arrow('↓'));
  const topicButton = h(`button.btn${practice ? '' : '.btn-accent'}`, { type: 'button', onclick: goTo(topicsBox) },
    h('span', 'Practice one topic'), arrow('↓'));
  const hero = h('section.next-exam', { 'aria-labelledby': `next-${key}` },
    h('div.next-main',
      h('p.next-eyebrow', 'Up next'),
      // The exam's name only: no day or days to go, since the class's sections write it on different days (the
      // owner's request, 2026-11-24). Its date in sets/courses.json still says when it stops being next.
      h('h2.next-title', { id: `next-${key}` }, next.exam),
      next.covers ? h('p.next-covers', next.covers) : null),
    h('div.next-actions', practice
      ? [h('a.btn.btn-accent', { href: `#/setup/${encodeURIComponent(practice.id)}` }, h('span', `Take the ${next.exam} practice exam`), arrow('→')),
          guidesButton, topicButton]
      : [topicButton, guidesButton]));

  const earlier = h('details.earlier-exams.home-section');
  const debriefBox = h('div.debrief-cards');
  group.paintDebriefs = (open = []) => fill(debriefBox, debriefCards(open.filter(d => d.course === group.course.code)));
  group.paintGuides = (uploaded = []) => {
    const all = arrange([...group.guides, ...uploaded.filter(g => g.course === group.course.code)], guideKey, group.order?.guides, newestGuide);
    const mine = all.filter(g => sameExam(g.exam, next.exam));
    fill(guideList, mine.map(guideRow));
    guideList.hidden = !mine.length;
    noGuides.hidden = !!mine.length;
    guidesLabel.textContent = mine.length ? `Study guides (${mine.length})` : 'Study guides';
    paintEarlier(all.filter(g => !sameExam(g.exam, next.exam)));
  };

  // Earlier exams, newest first, each with its sets and then its guides.
  function paintEarlier(guides) {
    const byExam = new Map();
    const add = (item, kind) => {
      const name = typeof item.exam === 'string' && item.exam.trim() ? item.exam.trim() : 'Other practice';
      if (!byExam.has(name)) byExam.set(name, { sets: [], guides: [] });
      byExam.get(name)[kind].push(item);
    };
    earlierSets.forEach(s => add(s, 'sets'));
    guides.forEach(g => add(g, 'guides'));
    earlier.hidden = !byExam.size;
    const nSets = earlierSets.length, nGuides = guides.length;
    const names = [...byExam.keys()];
    const counts = [nSets ? plural(nSets, 'question set') : null, nGuides ? plural(nGuides, 'study guide') : null].filter(Boolean).join(', ');
    fill(earlier,
      h('summary', h('span.earlier-title', 'Earlier exams'), ' ',
        h('span.earlier-count', `${names.length === 1 ? names[0] : plural(names.length, 'exam')} · ${counts}`)),
      h('div.earlier-body', [...byExam].map(([name, part]) => h('section.earlier-exam',
        h('h3.earlier-exam-title', name),
        h('ul.set-list', part.sets.map(setRow), part.guides.map(guideRow))))));
  }
  group.paintGuides();
  return [debriefBox, hero, topicsBox, guidesBox, earlier];
}

// The class with sets or guides whose next exam (sets/courses.json) comes first; -1 when no class has a dated one.
// A tie keeps the order of the class list.
function soonestClass(groups) {
  let best = -1, bestDate = null;
  groups.forEach((g, i) => {
    const date = g.course && (g.sets.length || g.guides.length) ? nextExam(g.course)?.date : null;
    if (date && (bestDate === null || date < bestDate)) [best, bestDate] = [i, date];
  });
  return best;
}

// The tab shown first is the one in the link (#/class/NU1120), else the one
// chosen during this visit, else the class whose exam comes next, else the
// first with sets or study guides. Choosing a tab changes the link without
// reloading the page, so it can be shared.
function classTabs(groups, wanted, onShow = null) {
  const find = key => (typeof key === 'string' ? groups.findIndex(g => g.key.toLowerCase() === key.toLowerCase()) : -1);
  const linked = find(wanted);
  let current = linked >= 0 ? linked : find(visitClass.get());
  if (current < 0) current = soonestClass(groups);
  if (current < 0) current = Math.max(0, groups.findIndex(g => g.sets.length || g.guides.length));
  if (linked >= 0) visitClass.set(groups[linked].key);
  else if (wanted) history.replaceState(history.state, '', classLink(groups[current].key));

  const tabs = groups.map((g, i) => h(g.course ? 'button.tab.class-tab' : 'button.tab.class-tab.other-tab', {
    type: 'button', role: 'tab', id: `class-tab-${i}`, 'aria-controls': `class-panel-${i}`, onclick: () => choose(i),
  }, g.course
    ? [h('span.class-code', g.course.code, g.course.term ? h('span.class-term', g.course.term) : null), h('span.class-name', g.course.name)]
    : [h('span.class-code', 'Other'), h('span.class-name', 'More practice')]));
  const panels = groups.map((g, i) => h('div.class-panel', { role: 'tabpanel', id: `class-panel-${i}`, 'aria-labelledby': `class-tab-${i}` },
    homeLists(g, 'No practice exams for this class yet.')));
  const tablist = h('div.tabs.class-tabs', { role: 'tablist', 'aria-label': 'Classes' }, tabs);
  // Phones (SPEC 11.8): a swipe left or right anywhere on the page (homeView
  // listens) shows the next or previous class; the dots show which one.
  const dots = groups.map(() => h('span.dot'));
  const hint = groups.length > 1 ? h('p.swipe-hint', { 'aria-hidden': 'true' }, h('span.dots-row', dots), 'Swipe for other classes') : null;
  const box = h('div.classes', tablist, hint, panels);
  box.swipe = way => {
    const next = current + (way === 'left' ? 1 : way === 'right' ? -1 : 0);
    if (next === current || !groups[next]) return;
    choose(next);
    panels[next].dataset.slide = way;
    panels[next].addEventListener('animationend', () => delete panels[next].dataset.slide, { once: true });
    if (tablist.getBoundingClientRect().top < 0) tablist.scrollIntoView({ block: 'start' });
  };
  tablist.addEventListener('keydown', e => {
    const last = tabs.length - 1;
    const next = { ArrowRight: current === last ? 0 : current + 1, ArrowLeft: current === 0 ? last : current - 1, Home: 0, End: last }[e.key];
    if (next == null) return;
    e.preventDefault();
    choose(next);
    tabs[next].focus();
  });

  function show(i) {
    current = i;
    tabs.forEach((tab, j) => {
      tab.setAttribute('aria-selected', String(j === i));
      tab.tabIndex = j === i ? 0 : -1;
    });
    panels.forEach((panel, j) => (panel.hidden = j !== i));
    dots.forEach((dot, j) => dot.classList.toggle('on', j === i));
    onShow?.(panels[i]);
  }

  function choose(i) {
    show(i);
    visitClass.set(groups[i].key);
    history.replaceState(history.state, '', classLink(groups[i].key));
  }

  show(current);
  return box;
}

// What the student was doing (the landing page mock-up's row of cards, SPEC 11.11): the exam in progress (its banner),
// the saved questions, and the last result. null when there's none of them.
function continueRow() {
  const n = savedCount();
  const last = lastAttempt();
  const missed = last?.missed?.length ?? 0;
  const cards = [
    resumeBanner(),
    n ? h('div.continue-card',
      h('p.continue-label', 'Saved questions'),
      h('p.continue-what', `${plural(n, 'question')} you saved to review`),
      h('a.continue-link', { href: '#/saved' }, 'Review them →')) : null,
    typeof last?.title === 'string' && Number.isFinite(last.percent) ? h('div.continue-card',
      h('p.continue-label', 'Last result'),
      h('p.continue-what', `${last.title}: ${last.percent}%`),
      h('a.continue-link', { href: missed ? '#/review/incorrect' : '#/results' }, missed ? 'See what you missed →' : 'See your results →')) : null,
  ].filter(Boolean);
  return cards.length ? h('div.continue-row', cards) : null;
}

function resumeBanner() {
  const st = activeExam();
  if (!st) return null;
  const left = timeLeft(st);
  const over = left != null && left <= 0;
  const paused = st.pausedAt && Date.now() - st.pausedAt < st.pauseLeftMs;
  const where = st.onGrid ? 'Reviewing your answers' : `Question ${st.index + 1} of ${st.questions.length}`;
  const banner = h('section.banner', { 'aria-label': 'Exam in progress' },
    h('div',
      h('p.banner-title', h('b', 'Exam in progress: '), st.title),
      h('p.banner-detail', over
        ? 'Time is up. Open the exam to see your score.'
        : `${where}${left != null ? ` · ${fmtClock(left)} left${paused ? ' (paused)' : ''}` : ''}`)),
    h('div.banner-actions',
      h('button.btn.btn-accent', { type: 'button', onclick: resumeExam }, over ? 'See my score' : 'Resume exam'),
      h('button.btn', { type: 'button', onclick: () => discard() }, 'Discard exam')));

  // Deletes the unfinished exam after asking. Scores from finished exams stay.
  async function discard() {
    const choice = await modal({
      title: 'Discard This Exam?',
      message: `Your progress in ${st.title} will be deleted, and its answers won't be scored. This can't be undone. Your scores from finished exams stay.`,
      buttons: [{ label: 'Keep it', value: 'keep', accent: true }, { label: 'Discard exam', value: 'discard' }],
    });
    if (choice !== 'discard') return;
    discardExam();
    banner.remove();
    (document.querySelector('.class-tab[aria-selected="true"]') ?? document.querySelector('.set-row a'))?.focus();
    toast('The exam was discarded.');
  }

  return banner;
}

// The best score on this browser (SPEC 11.3), or null.
// How much of a set the student knows, for the start page (the owner's choices, 2026-11-23), from each question's
// latest result. A set with the study guide's facts ("facts", SPEC 11.3): a fact is known once 2 of its questions
// were last answered right, or its only one. Other sets: the questions last answered right. A question missed the
// last time never counts. Returns { facts, done, total, pct }, pct rounded down, so 100% means all of it.
function knownShare(set, seenIds, missedIds) {
  const right = id => seenIds.has(id) && !missedIds.has(id);
  const shown = new Set(set.questions.map(q => q.id));
  const facts = set.facts && typeof set.facts === 'object' && !Array.isArray(set.facts)
    ? Object.values(set.facts).map(ids => (Array.isArray(ids) ? ids.filter(id => shown.has(id)) : [])).filter(ids => ids.length) : [];
  const done = facts.length
    ? facts.filter(ids => ids.filter(right).length >= Math.min(2, ids.length)).length
    : set.questions.filter(q => right(q.id)).length;
  const total = facts.length || set.questions.length;
  return { facts: facts.length > 0, done, total, pct: total ? Math.floor((100 * done) / total) : 0 };
}

// The questions on the study guide's facts the student doesn't know yet, for "Practice what you don't know yet" on
// the start page (the owner's request, 2026-12-02): of each fact not known yet (knownShare's rule), its questions not
// last answered right, so the practice brings only what's left to learn. Empty for a set without facts.
function gapQuestions(set, seenIds, missedIds) {
  const right = id => seenIds.has(id) && !missedIds.has(id);
  const shown = new Set(set.questions.map(q => q.id));
  const wanted = new Set();
  const facts = set.facts && typeof set.facts === 'object' && !Array.isArray(set.facts) ? Object.values(set.facts) : [];
  for (const list of facts) {
    const ids = Array.isArray(list) ? list.filter(id => shown.has(id)) : [];
    if (!ids.length || ids.filter(right).length >= Math.min(2, ids.length)) continue;
    for (const id of ids) if (!right(id)) wanted.add(id);
  }
  return set.questions.filter(q => wanted.has(q.id)).map(q => q.id);
}

// Practicing several topics together (the owner's request, 2026-11-23), on the start page's and the results page's
// topic lists: a box on each topic's row, and a button that starts a practice of the ticked topics once two or more
// are ticked (the usual practice size, split evenly among them: evenTopics). Nothing starts ticked.
function topicPicker(start) {
  const ticked = new Set();
  const button = h('button.btn.btn-accent.pick-start', { type: 'button' });
  const hint = h('span.pick-hint', 'Tick two or more topics to practice them together.');
  const paint = () => {
    button.disabled = ticked.size < 2;
    fill(button, ticked.size < 2 ? 'Practice the ticked topics' : `Practice ${ticked.size} topics`);
    hint.hidden = ticked.size >= 2;
  };
  button.addEventListener('click', () => ticked.size >= 2 && start([...ticked]));
  paint();
  return {
    box(topic) {
      const input = h('input.ctl.pick-box', { type: 'checkbox', 'aria-label': `Tick ${topic}` });
      input.addEventListener('change', () => {
        if (input.checked) ticked.add(topic);
        else ticked.delete(topic);
        paint();
      });
      return h('label.pick-label', input);
    },
    bar: h('div.pick-bar', button, hint),
  };
}

function bestScore(set, past = setHistory(set.id)) {
  const counted = past.filter(a => countsForBest(a, set));
  return counted.length ? Math.max(...counted.map(a => a.percent)) : null;
}

function setRow(set) {
  const total = set.questions.length;
  const count = examCount(set, false) ?? total; // what exam simulation gives (SPEC 11.3)
  const minutes = Math.round(timeLimitMs(set, count, { timer: 'standard' }) / 60000);
  const phoneCount = examCount(set, true) ?? total; // on a phone: half of a long exam (30 of 60, 29 of 58)
  const phoneMinutes = Math.round(timeLimitMs(set, phoneCount, { timer: 'standard' }) / 60000);
  const past = setHistory(set.id);
  const last = past.at(-1);
  const best = bestScore(set, past);
  const known = new Set(set.questions.map(q => q.id));
  const missed = (last?.missed ?? []).filter(id => known.has(id));
  const lastScope = last?.scope === 'missed' ? `, ${plural(last.count, 'missed question')}`
    : last?.scope === 'saved' ? `, ${plural(last.count, 'saved question')}`
    : last?.scope === 'gaps' ? `, ${plural(last.count, 'question')} on what you didn't know yet`
    : last?.scope === 'part' ? `, ${plural(last.count, 'question')}` : '';
  // Phones (SPEC 11.8): the description, and the size of the whole set, open under More details.
  const desc = set.description ? h('p.set-desc', set.description) : null;
  const more = desc || count < total ? h('button.more-details', { type: 'button', 'aria-expanded': 'false' }, 'More details') : null;
  more?.addEventListener('click', () => {
    const open = row.classList.toggle('show-details');
    more.setAttribute('aria-expanded', String(open));
    more.textContent = open ? 'Fewer details' : 'More details';
  });
  const row = h('li.set-row',
    h('div.set-info',
      set.exam ? h('p.set-exam', h('span.tag', set.exam)) : null,
      h('h3', set.title),
      desc,
      h('p.set-meta', count < total
        ? [h('span.meta-wide', `${plural(count, 'question')} per exam, from a set of ${total} · ${minutes} minutes`),
            h('span.meta-phone', `${plural(phoneCount, 'question')} · ${phoneMinutes} min`)] // phones: the whole line is under More details
        : `${plural(total, 'question')} · ${minutes} minutes`),
      last ? h('p.set-history',
        'Last score: ', h('b', `${last.percent}%`), ` (${fmtDate(last.at, true)}${lastScope})`,
        best != null ? [' · Best: ', h('b', `${best}%`)] : null) : null),
    h('div.set-actions',
      h('a.btn.btn-accent', { href: `#/setup/${encodeURIComponent(set.id)}` }, 'Start'),
      missed.length ? h('button.btn', { type: 'button', onclick: () => retakeMissed(set, missed, last.settings) }, `Retake missed (${missed.length})`) : null,
      more));
  return row;
}

// A study guide (SPEC 11): its exam, title, and a Download button. The saved
// file is named after the class and title, like "NU1110 Exam 2 Study Guide.pdf".
// Uploaded guides (SPEC 11.2) show their size and the day they were added.
function guideRow(guide) {
  const [year, month, day] = guide.updated?.split('-').map(Number) ?? [];
  const facts = guide.uploaded
    ? ['PDF', formatSize(guide.size), guide.added ? `Added ${fmtDate(guide.added, true)}` : null]
    : ['PDF', guide.pages ? plural(guide.pages, 'page') : null,
        guide.updated ? `Updated ${fmtDate(new Date(year, month - 1, day).getTime(), true)}` : null];
  return h('li.set-row.guide-row',
    h('div.set-info',
      h('p.set-exam', h('span.tag', guide.exam)),
      h('h3', guide.title),
      guide.description ? h('p.set-desc', guide.description) : null,
      h('p.set-meta', facts.filter(Boolean).join(' · '))),
    h('div.set-actions', guide.uploaded
      ? downloadButton(guide)
      : h('a.btn.btn-accent', {
          href: `guides/${encodeURIComponent(guide.file)}`,
          download: guideFileName(guide),
          'aria-label': `Download ${guide.title} (PDF)`,
          onclick: () => track('guide-download', { class: guide.course, guide: guide.title, kind: 'published' }),
        }, 'Download')));
}

// SPEC 5.3: names the file, the question, and the problem in plain words.
function problemsPanel(problems) {
  const byFile = new Map();
  for (const p of problems) {
    if (!byFile.has(p.file)) byFile.set(p.file, { title: p.title, items: [] });
    byFile.get(p.file).items.push(p);
  }
  return h('section.problems', { 'aria-labelledby': 'problems-title' },
    h('h2#problems-title', 'Some files could not be loaded'),
    h('p.problems-lead', 'The files below have mistakes. Until they are fixed, the question sets and study guides they hold are left off the site. Everything else on the site works normally.'),
    [...byFile].map(([file, { title, items }]) => h('div.problem-file',
      h('h3', h('code', file), title ? ` · ${title}` : ''),
      h('ul', items.map(p => h('li',
        p.where ? h('b', `${p.where}: `)
          : p.question ? h('b', `Question ${p.question}${p.qid ? ` ("${p.qid}")` : ''}: `) : null,
        p.problem,
        p.code ? h('pre.problem-code', p.code) : null))))));
}

// ---------- setup (SPEC 4.1–4.3) ----------

// #/setup/<id>: a card per mode, each with its own Start, and Change settings
// for everything else (the owner's choice from the mock-ups, 2026-11-02).
async function setupView(root, { args, isCurrent }) {
  const main = h('main.wrap.setup', heartbeat('Getting your practice exam ready…')); // SPEC 11.13
  root.replaceChildren(page(main));
  const [loaded, changes] = await Promise.all([loadSomeSets([args[0]]), currentChanges()]); // just this set
  if (!isCurrent()) return;
  const { courses } = loaded;
  const set = withChanges(loaded.sets, changes, courses).find(x => x.id === args[0]); // with the host's changes (SPEC 11.3)
  if (!set) {
    document.title = SITE_NAME;
    fill(main, h('h1.page-title', 'Question set not found'),
      h('p', "This question set isn't on the site. ", h('a', { href: '#/' }, 'Go to the homepage')));
    return;
  }
  document.title = `${set.title} · ${SITE_NAME}`;
  // Back to the set's class tab (SPEC 11).
  const course = courses.find(c => c.code === set.course);
  const back = course ? classLink(course.code) : courses.length ? classLink('other') : '#/';

  // Each mode has its own number of questions: practice mode's is smaller on phones (SPEC 4.2).
  const modeCount = { practice: practiceCount(set), exam: examCount(set) };
  const modeSettings = name => ({ ...DEFAULT_SETTINGS, ...PRESETS[name], preset: name, count: modeCount[name] });
  const size = settings => chooseQuestions(set, { ...settings, shuffleQuestions: false }).length;
  const topics = [...new Set(set.questions.map(q => q.topic))];
  const types = QUESTION_TYPES.filter(t => set.questions.some(q => q.type === t));

  // The instruction box (SPEC 4.1): how many items, the time, and how the exam works.
  function instructions(settings, n) {
    const ms = timeLimitMs(set, n, settings);
    return h('div.setup-box',
      h('p.setup-lead', h('b', `This assessment has ${plural(n, 'item')}. `),
        settings.timer === 'off' ? 'It is untimed.' : `You have ${minutesText(ms)} to complete it.`),
      h('ul',
        h('li', settings.reveal === 'each' ? 'You will see the answer and rationale after each question.' : 'You will see your score, answers, and rationales at the end.'),
        h('li', settings.navigation === 'back' ? 'You can go back to earlier questions. Flag a question to skip it for now and come back to it later.' : 'Select Continue to move to the next question. You cannot go back.'),
        ms ? h('li', 'You can pause the timer for up to 5 minutes in total.') : null,
        settings.fullscreen && fullscreenAvailable() ? h('li', `The exam opens in full screen.${phone.matches ? '' : ' Press Esc to leave full screen.'}`) : null));
  }

  // Starts an exam with these settings, from a click. A timed one shows the
  // instruction box first, with Begin, so the timer never starts by surprise.
  // mode: the mode the settings came from, for the usage stats.
  function go(settings, mode, scope = null, onStart = null) {
    const start = () => begin(set, settings, () => {
      trackStart(set, settings, mode, modeCount[mode], topics.length, types.length);
      onStart?.();
    }, scope);
    const n = size(settings);
    if (!timeLimitMs(set, n, settings)) return start();
    modal({
      title: settings.preset === 'exam' ? 'Exam Simulation' : 'Timed Exam',
      message: instructions(settings, n),
      buttons: [{ label: 'Begin', value: 'begin', ink: true }, { label: 'Not now', value: 'no' }],
      sheet: true,
      kind: 'ready-sheet',
    }).then(choice => choice === 'begin' && start());
  }

  // --- a card per mode (SPEC 4.2) ---
  function modeCard(name, title, iconName, desc, label, look) {
    const settings = modeSettings(name);
    const n = size(settings);
    const ms = timeLimitMs(set, n, settings);
    return h(`section.mode-card.mode-${name}`, { 'aria-labelledby': `mode-${name}` },
      h('div.mode-head',
        h('span.mode-icon', icon(iconName)),
        h('div', h('h2.mode-title', { id: `mode-${name}` }, title), h('p.mode-facts', `${plural(n, 'question')} · ${ms ? minutesText(ms) : 'Untimed'}`))),
      h('p.mode-desc', desc),
      h(`button.btn.btn-start.${look}`, { type: 'button', onclick: () => go(modeSettings(name), name) }, label));
  }

  // --- Change settings (SPEC 4.3): every setting, in a panel with its own Start ---
  const s = modeSettings('practice');
  let chosen = 'practice'; // the mode the panel's settings started from, for the usage stats
  let panel = null; // the open panel
  const syncs = []; // functions that copy s into the panel

  // Radio buttons drawn as a row of segments. pick(value) sets s; by default s[key].
  function segments(key, legend, options, { pick = value => (s[key] = value), quiet = false } = {}) {
    const inputs = options.map(([value, label]) => {
      const input = h('input.seg-input', { type: 'radio', name: key === 'preset' ? 'preset' : `set-${key}`, value });
      input.addEventListener('change', () => {
        pick(value);
        changed();
      });
      return [input, h('label.seg', { class: `seg-${value}` }, input, typeof label === 'string' ? h('span', label) : label)];
    });
    syncs.push(() => inputs.forEach(([input]) => (input.checked = s[key] === input.value)));
    return h('fieldset.setting', h(quiet ? 'legend.sr-only' : 'legend', legend), h('div.segs', inputs.map(([, label]) => label)));
  }

  // A switch that sets s[key] to on or off.
  function toggle(key, label, on = true, off = false) {
    const input = h('input.switch', { type: 'checkbox', role: 'switch' });
    input.addEventListener('change', () => {
      s[key] = input.checked ? on : off;
      changed();
    });
    syncs.push(() => (input.checked = s[key] === on));
    return h('label.switch-line', h('span', label), input);
  }

  // Check boxes for topics or question types, under a row that opens them;
  // s[key] is null while every box is on.
  function filterBoxes(key, title, values, labelOf) {
    const inputs = values.map(value => {
      const input = h('input.ctl', { type: 'checkbox', value });
      input.addEventListener('change', () => {
        const on = inputs.filter(i => i.checked).map(i => i.value);
        s[key] = on.length === values.length ? null : on;
        changed();
      });
      return input;
    });
    const shown = h('span.row-val');
    const all = h('button.link-btn', {
      type: 'button',
      onclick: () => {
        s[key] = null;
        changed();
      },
    }, 'Select all');
    syncs.push(() => {
      inputs.forEach(i => (i.checked = !s[key] || s[key].includes(i.value)));
      shown.textContent = s[key] ? `${s[key].length} of ${values.length}` : `All ${values.length}`;
      all.hidden = !s[key];
    });
    return h('details.filter-row',
      h('summary', h('span', title), shown, icon('chevron')),
      h('div.filter-list', inputs.map((input, n) => h('label.choice-line', input, h('span', labelOf(values[n])))), all));
  }

  // Number of questions: a box with − and +, and quick picks (each mode's number, and all).
  const matching = () => size({ ...s, count: null });
  const countInput = h('input.num-input', { type: 'number', min: '1', step: '1', inputmode: 'numeric', 'aria-label': 'Number of questions' });
  const countOf = h('span.count-of');
  function setCount(n) {
    s.count = !n || n >= matching() ? null : Math.max(1, n);
    changed();
  }
  countInput.addEventListener('input', () => setCount(parseInt(countInput.value, 10)));
  const step = by => () => setCount(Math.max(1, Math.min(s.count ?? matching(), matching()) + by));
  const fewer = h('button.step-btn', { type: 'button', 'aria-label': 'Fewer questions', onclick: step(-1) }, '−');
  const more = h('button.step-btn', { type: 'button', 'aria-label': 'More questions', onclick: step(1) }, '+');
  const picks = [...new Set([modeCount.practice, modeCount.exam].filter(Boolean))].sort((a, b) => a - b)
    .map(n => [n, h('button.pick', { type: 'button', onclick: () => setCount(n) }, String(n))]);
  const allPick = h('button.pick', { type: 'button', onclick: () => setCount(null) });
  syncs.push(() => {
    const most = matching();
    const now = Math.min(s.count ?? most, most);
    countInput.max = String(most);
    if (document.activeElement !== countInput) countInput.value = String(now);
    countOf.textContent = `of ${most}`;
    for (const [n, button] of picks) {
      button.hidden = n >= most;
      button.setAttribute('aria-pressed', String(now === n));
    }
    allPick.textContent = `All ${most}`;
    allPick.setAttribute('aria-pressed', String(now === most));
    fewer.disabled = now <= 1;
    more.disabled = now >= most;
  });

  // The timer: Off, the standard time, or a number of minutes.
  const minutesInput = h('input.num-input', { type: 'number', min: '1', max: '600', step: '1', inputmode: 'numeric', 'aria-label': 'Custom time in minutes' });
  minutesInput.addEventListener('input', () => {
    const m = parseInt(minutesInput.value, 10);
    s.minutes = m >= 1 ? Math.min(m, 600) : null;
    s.timer = 'custom';
    changed();
  });
  const customLine = h('label.custom-minutes', minutesInput, h('span', 'minutes'));
  syncs.push(() => {
    if (document.activeElement !== minutesInput) minutesInput.value = s.minutes ?? '';
    customLine.hidden = s.timer !== 'custom';
  });
  const standardTime = h('small');
  const standardLabel = h('span', 'Standard', standardTime);

  const customNote = h('p.custom-note', { hidden: true }, 'You changed some settings, so neither mode is selected. These settings will be used.');
  const reset = h('button.link-btn.reset-btn', {
    type: 'button',
    onclick: () => {
      Object.assign(s, modeSettings(chosen));
      changed();
    },
  }, 'Reset');
  const problem = h('p.setup-problem', { role: 'alert' });
  const startBtn = h('button.btn.btn-ink.btn-start', {
    type: 'button',
    onclick: () => {
      panel?.close('start');
      go({ ...s }, chosen);
    },
  });
  const form = h('div.settings-panel',
    h('div.panel-top',
      segments('preset', 'Mode', [['practice', 'Practice mode'], ['exam', 'Exam simulation']], {
        quiet: true,
        pick: name => {
          Object.assign(s, PRESETS[name], { count: modeCount[name] });
          chosen = name;
        },
      }),
      reset),
    customNote,
    h('fieldset.setting',
      h('legend', 'Number of questions'),
      h('div.count-row', h('div.stepper', fewer, countInput, more), countOf),
      h('div.picks', picks.map(([, button]) => button), allPick),
      h('p.setting-note', "Questions are spread across the topics. Ones you haven't seen yet come first, with a few you missed before mixed in. A case study's questions come a few at a time, in order.")),
    segments('timer', 'Timer', [['off', 'Off'], ['standard', standardLabel], ['custom', 'Custom']]),
    customLine,
    segments('reveal', 'Show answers', [['each', 'After each question'], ['end', 'At the end']]),
    h('div.filter-rows',
      filterBoxes('topics', 'Topics', topics, t => `${t} (${set.questions.filter(q => q.topic === t).length})`),
      filterBoxes('types', 'Question types', types, t => `${typeLabel(t)} (${set.questions.filter(q => q.type === t).length})`)),
    segments('textSize', 'Text size', [['standard', 'Standard'], ['large', 'Large'], ['larger', 'Larger']]),
    h('div.switches',
      toggle('navigation', 'Go back and flag questions', 'back', 'continue'),
      toggle('shuffleQuestions', 'Shuffle question order'),
      toggle('shuffleChoices', 'Shuffle answer choices'),
      fullscreenAvailable() ? toggle('fullscreen', 'Full screen') : null,
      toggle('calculator', 'Calculator')),
    h('div.panel-actions', problem, startBtn));

  // After any change: work out which mode still matches, then redraw.
  // (Boxes being typed in are left alone; see the sync functions above.)
  function changed() {
    if (s.timer === 'custom' && s.minutes == null && document.activeElement !== minutesInput) {
      // Start a custom timer from the standard time.
      s.minutes = Math.max(1, Math.round(timeLimitMs(set, size(s), { ...s, timer: 'standard' }) / 60000));
    }
    s.preset = presetMatches(s, 'exam') ? 'exam' : presetMatches(s, 'practice') ? 'practice' : 'custom';
    syncs.forEach(fn => fn());
    const n = size(s);
    standardTime.textContent = `${Math.round(timeLimitMs(set, n, { ...s, timer: 'standard' }) / 60000)} min`;
    customNote.hidden = s.preset !== 'custom';
    const needMinutes = s.timer === 'custom' && !(s.minutes >= 1);
    problem.textContent = !n ? 'No questions match these settings. Turn on more topics or question types.'
      : needMinutes ? 'Enter how many minutes the custom timer should run.' : '';
    startBtn.disabled = !n || needMinutes;
    startBtn.textContent = n ? `Start · ${plural(n, 'question')}` : 'Start';
  }

  const settingsBtn = h('button.settings-open', {
    type: 'button',
    'aria-haspopup': 'dialog',
    onclick: () => {
      changed();
      panel = modal({ title: 'Settings', message: form, sheet: true, kind: 'settings-sheet' });
      panel.then(() => (panel = null));
    },
  },
  h('span.mode-icon', icon('sliders')),
  h('span.settings-text', h('b', 'Change settings'), h('span', 'Questions, timer, topics, text size')),
  icon('chevron'));

  // Phones (SPEC 11.8): the description opens under About this set.
  const about = set.description ? h('p.lead.set-about#set-about', set.description) : null;
  const aboutBtn = about ? h('button.about-btn', { type: 'button', 'aria-expanded': 'false', 'aria-controls': 'set-about' }, 'About this set') : null;
  aboutBtn?.addEventListener('click', () => aboutBtn.setAttribute('aria-expanded', String(main.classList.toggle('show-about'))));
  const past = setHistory(set.id);
  const best = bestScore(set, past);

  // How much of what's tested the student knows, from every question's latest result on this browser (the owner's
  // choices, 2026-11-23; until then "You've seen 18 of 50 questions"): a set with the study guide's facts counts the
  // facts known, and others the questions answered right.
  const seenIds = lastSeen(set);
  const missedIds = lastMissed(set);
  const seenCount = set.questions.filter(q => seenIds.has(q.id)).length;
  const known = knownShare(set, seenIds, missedIds);
  // Practice what you don't know yet (the owner's request, 2026-12-02): for a set with the study guide's facts, a
  // practice of the usual size made only of questions on facts the student doesn't know yet (gapQuestions), once
  // they've started; the blueprint and facts first still pick among them (chooseQuestions with "only").
  const gaps = known.facts ? gapQuestions(set, seenIds, missedIds) : [];
  const gapsBtn = gaps.length ? h('button.btn.btn-accent.gaps-start', {
    type: 'button',
    onclick: () => go({ ...modeSettings('practice'), only: gaps }, 'practice', 'gaps',
      () => track('practice-gaps', { set: set.id, class: set.course ?? 'other', questions: gaps.length })),
  }, icon('bulb'), "Practice what you don't know yet") : null;
  const progressBox = seenCount ? h('div.set-progress',
    h('p.progress-line', h('b', `${known.pct}% ${known.facts ? 'of the study guide known' : 'of the questions answered right'}`),
      ` · ${known.done} of ${plural(known.total, known.facts ? 'fact' : 'question')}, ${known.total - known.done} to go`),
    h('div.progress-track', {
      role: 'progressbar', 'aria-label': known.facts ? 'Study guide facts known' : 'Questions answered right', 'aria-valuemin': '0',
      'aria-valuemax': String(known.total), 'aria-valuenow': String(known.done),
    }, h('span.progress-fill', { style: `width: ${known.pct}%` })),
    h('p.progress-note', known.facts
      ? 'A fact counts once you\'ve answered 2 of its questions right (its only question, if it has one). A question you missed the last time doesn\'t count.'
      : 'A question counts once your last answer to it was right.'),
    gapsBtn) : null;

  // Practice by topic, weakest first (the owner's choice, 2026-11-13): each topic with how the student did on its
  // questions the last time they saw them, the weakest at the top, then the topics not tried yet. Each row's Practice
  // starts that topic; ticking two or more starts them together (the owner's request, 2026-11-23).
  const topicRows = topics.length < 2 ? [] : topics.map(t => {
    const qs = set.questions.filter(q => q.topic === t);
    const seen = qs.filter(q => seenIds.has(q.id)).length;
    return { t, total: qs.length, seen, right: seen - qs.filter(q => missedIds.has(q.id)).length };
  }).sort((a, b) => (a.seen ? a.right / a.seen : 2) - (b.seen ? b.right / b.seen : 2) || b.seen - a.seen || a.t.localeCompare(b.t));
  const picker = topicPicker(chosen => go({ ...modeSettings('practice'), topics: chosen, evenTopics: true }, 'practice'));
  // Folded until the student opens it (the owner's request, 2026-12-02: the NU1110 Final's 21 topics all at once were
  // too much), like Change settings above it: a row with the number of topics, and the list under it when opened.
  const topicBody = h('div.topic-body#topic-body', { hidden: true },
    h('p.topic-note', seenCount ? 'Your weakest topics come first, by your latest answer to each question.' : 'Practice just the questions on one topic, or tick a few to practice them together.'),
    h('ul.topic-list', topicRows.map(r => h('li.topic-row',
      picker.box(r.t),
      h('div.topic-info',
        h('span.topic-name', r.t),
        h('span.topic-score', r.seen ? `${r.right} of ${r.seen} right` : `${plural(r.total, 'question')} · not tried yet`),
        r.seen ? h('span.topic-track', { 'aria-hidden': 'true' }, h('span.topic-fill', { style: `width: ${Math.round((100 * r.right) / r.seen)}%` })) : null),
      h('button.btn.btn-small', { type: 'button', 'aria-label': `Practice ${r.t}`, onclick: () => go({ ...modeSettings('practice'), topics: [r.t] }, 'practice') },
        'Practice')))),
    picker.bar);
  const topicToggle = h('button.settings-open.topic-toggle', { type: 'button', 'aria-expanded': 'false', 'aria-controls': 'topic-body' },
    h('span.mode-icon', icon('chart')),
    h('span.settings-text', h('b', 'Practice by topic'), h('span', `${plural(topicRows.length, 'topic')}: practice one, or tick a few together`)),
    icon('chevron'));
  topicToggle.addEventListener('click', () => {
    const open = topicBody.hidden;
    topicBody.hidden = !open;
    topicToggle.setAttribute('aria-expanded', String(open));
  });
  const topicBox = topicRows.length ? h('section.topic-practice', { 'aria-labelledby': 'topic-practice-title' },
    h('h2.topic-heading#topic-practice-title', topicToggle),
    topicBody) : null;

  fill(main,
    h('p.crumb', h('a', { href: back }, '← ', course ? [h('span.crumb-code', `${course.code} `), course.name] : 'All question sets')),
    set.exam ? h('p.set-exam', h('span.tag', set.exam)) : null,
    h('h1.page-title', set.title),
    h('p.setup-meta', `${plural(set.questions.length, 'question')} in this set`,
      past.length ? [' · Last score ', h('b', `${past.at(-1).percent}%`)] : null,
      best != null ? [' · Best ', h('b', `${best}%`)] : null),
    aboutBtn,
    about,
    progressBox,
    h('div.mode-cards',
      modeCard('practice', 'Practice mode', 'bulb', 'See the answer and rationale after each question. Go back and flag questions anytime.', 'Start practice', 'btn-accent'),
      modeCard('exam', 'Exam simulation', 'timer',
        `Like test day: timed, ${fullscreenAvailable() ? 'full screen, ' : ''}no going back. Answers and rationales at the end.`, 'Start exam', 'btn-ink')),
    settingsBtn,
    topicBox);
  changed();
}

// ---------- results (SPEC 4.5) ----------

async function resultsView(root, { isCurrent }) {
  document.title = `Results · ${SITE_NAME}`;
  const r = lastAttempt();
  const main = h('main.wrap.results');
  root.replaceChildren(page(main));
  if (!r) {
    fill(main, h('h1.page-title', 'No results yet'),
      h('p', 'Finish an exam to see your results here. ', h('a', { href: '#/' }, 'Go to the homepage')));
    return;
  }
  const { sets, courses } = await loadSomeSets([r.setId]);
  if (!isCurrent()) return;
  const set = withChanges(sets, cachedChanges(), courses).find(x => x.id === r.setId);
  // A practice exam from a search (SPEC 11.14) isn't a set on the site: its questions came with the result, so its
  // missed questions can still be retaken.
  const searched = !set && String(r.setId).startsWith('search--') && Array.isArray(r.questions)
    ? { id: r.setId, title: r.title, course: r.setId.replace(/^search--/, '').replace(/^other$/, '') || null, questions: r.questions, cases: r.cases ?? {} }
    : null;
  const fullyCorrect = r.items.length - r.missed.length;
  const mode = { exam: 'Exam simulation', practice: 'Practice mode' }[r.settings?.preset] ?? 'Custom settings';
  const early = r.reason === 'early';
  const scope = r.scope === 'missed' ? ' · Missed questions only'
    : r.scope === 'saved' ? ' · Saved questions only'
    : r.scope === 'gaps' ? " · What you didn't know yet"
    : early ? ` · Finished early: ${r.items.length} of ${r.total} answered`
    : r.scope === 'part' && set ? ` · ${r.items.length} of ${set.questions.length} questions` : '';
  const byType = groupBy(r.items, i => i.type)
    .sort((a, b) => QUESTION_TYPES.indexOf(a[0]) - QUESTION_TYPES.indexOf(b[0]))
    .map(([type, g]) => [typeLabel(type), g]);
  // The first-try score (SPEC 11.9): shown when some questions were ones this
  // browser had seen before. When none were, the score above already is one.
  const first = r.firstTry;
  const repeats = first ? r.items.length - first.total : 0;
  const easier = ' A question is easier the second time, so your first-try score is the better guide to the real exam.';
  const firstTry = !repeats ? null
    : first.total
      ? h('p.first-try', h('b', `First try: ${first.right} of ${plural(first.total, 'new question')} fully correct (${Math.round((100 * first.right) / first.total)}%).`),
        repeats === 1 ? ' The other question was one you\'d seen before.' : ` The other ${repeats} were questions you'd seen before.`, easier)
      : h('p.first-try', h('b', r.items.length === 1 ? 'You\'d seen this question before.' : `You'd seen all ${r.items.length} of these questions before.`),
        ' A question is easier the second time, so new questions are the better guide to the real exam.');
  // The questions that were back because they were missed before (the owner's choice, 2026-11-13).
  const again = Array.isArray(r.again) ? r.again : [];
  const againRight = again.filter(a => a.right).length;
  const againLine = !again.length ? null : h('p.again-line', icon('redo'), h('span', again.length === 1
    ? againRight ? "You got the question you'd missed before right this time." : "The question you'd missed before is still one to work on."
    : `You got ${againRight} of the ${again.length} questions you'd missed before right this time.`));
  // Practice a topic from its row (the owner's choice, 2026-11-13), or tick a few rows to practice them together
  // (the owner's request, 2026-11-23).
  const inSet = topic => !!set?.questions.some(q => q.topic === topic);
  const practiceTopic = set ? topic => (inSet(topic)
    ? h('button.btn.btn-small', {
        type: 'button', 'aria-label': `Practice ${topic}`,
        onclick: () => begin(set, { ...DEFAULT_SETTINGS, ...PRESETS.practice, preset: 'practice', topics: [topic], count: practiceCount(set) },
          () => track('practice-topic', { set: set.id, class: set.course ?? 'other', from: 'results' })),
      }, 'Practice')
    : null) : null;
  const topicGroups = groupBy(r.items, i => i.topic).sort((a, b) => a[0].localeCompare(b[0]));
  const picker = set && topicGroups.filter(([topic]) => inSet(topic)).length >= 2
    ? topicPicker(chosen => begin(set, { ...DEFAULT_SETTINGS, ...PRESETS.practice, preset: 'practice', topics: chosen, evenTopics: true, count: practiceCount(set) },
      () => track('practice-topics', { set: set.id, class: set.course ?? 'other', from: 'results', topics: chosen.length })))
    : null;

  fill(main,
    h('h1.page-title', 'Exam Results'),
    h('p.lead', `${r.title} · ${fmtDate(r.finishedAt)} · ${mode}${scope}`),
    r.reason === 'time' ? h('p.notice', 'Time ran out, so your exam was submitted automatically.') : null,
    early ? h('p.notice', `You finished early, so this score is for the ${r.items.length === 1 ? 'question' : `${r.items.length} questions`} you answered`
      + `${r.total > r.items.length ? `, out of ${r.total}` : ''}. Questions you didn't answer aren't counted, and this attempt doesn't count toward your best score.`) : null,
    h('div.score-card',
      h('p.score-big', `${r.percent}%`),
      h('div.score-facts',
        h('p', h('b', `${r.earned} of ${r.possible} points`)),
        h('p', `${fullyCorrect} of ${plural(r.items.length, 'question')} fully correct`),
        h('p', `Time used: ${fmtClock(r.timeUsedMs)}`))),
    firstTry,
    againLine,
    h('p.note.note-wide', 'Next-generation (NGN) questions, such as matrix, drop-down, highlight, and bow tie, can earn partial credit, so your score is the points you earned out of the points possible.'),
    // Phones (the owner's choice, 2026-11-16): big buttons, the first three full width, and the note at the end.
    h('div.result-actions',
      h('a.btn.btn-accent.ra-wide', { href: '#/review' }, 'Review all answers'),
      r.missed.length
        ? h('a.btn.ra-wide', { href: '#/review/incorrect' }, `Review incorrect only (${r.missed.length})`)
        : h('button.btn.ra-none', { type: 'button', disabled: true }, 'No incorrect answers'),
      (set ?? searched) && r.missed.length
        ? h('button.btn.ra-wide', { type: 'button', onclick: () => retakeMissed(set ?? searched, r.missed, r.settings) }, `Retake missed questions (${r.missed.length})`)
        : null,
      set ? h('a.btn', { href: `#/setup/${encodeURIComponent(set.id)}` }, 'Retake this set') : null,
      savedLink(),
      h('a.btn', { href: '#/' }, 'Home')),
    perfTable('Performance by topic', 'Topic', topicGroups, practiceTopic, picker && { box: topic => (inSet(topic) ? picker.box(topic) : null), bar: picker.bar }),
    perfTable('Performance by question type', 'Question type', byType),
    h('p.note.note-phone', 'Next-generation (NGN) questions, such as matrix, drop-down, highlight, and bow tie, can earn partial credit, so your score is the points you earned out of the points possible.'));
}

function groupBy(items, keyOf) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    const g = groups.get(key) ?? { questions: 0, earned: 0, max: 0 };
    g.questions++;
    g.earned += item.earned;
    g.max += item.max;
    groups.set(key, g);
  }
  return [...groups];
}

// action: a button for a row (Practice, on the topics), or null.
// pick: { box(name), bar }, a box on each row for practicing several topics together (topicPicker), or null.
function perfTable(title, firstHeader, rows, action = null, pick = null) {
  return h('section.perf-section',
    h('h2.section-title', title),
    pick ? h('p.topic-note', 'Tick two or more topics to practice them together, or use a topic\'s own Practice.') : null,
    h('div.table-scroll', h('table.perf',
      h('thead', h('tr',
        h('th', { scope: 'col' }, firstHeader),
        h('th.num.q-col', { scope: 'col' }, 'Questions'),
        h('th.num', { scope: 'col' }, 'Points'),
        h('th', { scope: 'col' }, 'Score'),
        action ? h('td.act-cell') : null)),
      h('tbody', rows.map(([name, g]) => {
        const pct = g.max ? Math.round((g.earned / g.max) * 100) : 0;
        const box = pick?.box(name);
        return h('tr',
          h('th', { scope: 'row' }, box ? h('span.pick-name', box, h('span', name)) : name),
          h('td.num.q-col', g.questions),
          h('td.num', `${g.earned} / ${g.max}`),
          h('td.bar-cell', h('div.bar',
            h('span.bar-track', { 'aria-hidden': 'true' }, h('span.bar-fill', { style: `width: ${pct}%` })),
            h('span.bar-pct', `${pct}%`))),
          action ? h('td.act-cell', action(name)) : null);
      })))),
    pick?.bar ?? null);
}

// ---------- saved questions (SPEC 11.7) ----------

// "Saved questions (3)" on the homepage and the results page, once there are some.
function savedLink() {
  const n = savedCount();
  return n ? h('a.btn.saved-link', { href: '#/saved' }, icon('bookmark'), `Saved questions (${n})`) : null;
}

// A set's saved questions as [question id, when saved], newest first.
const newestSaved = entry => Object.entries(entry?.questions ?? {}).sort((a, b) => b[1] - a[1]);

// The stem as plain text, shortened, for the list.
function stemStart(q, length = 160) {
  const t = document.createElement('template');
  t.innerHTML = q.stem;
  const text = t.content.textContent.replace(/\s+/g, ' ').trim();
  return text.length > length ? `${text.slice(0, length - 1).trimEnd().replace(/[.,;:]+$/, '')}…` : text;
}

// #/saved: the saved questions by class and set (in the homepage's order),
// newest first, each with View answer and Remove, and Practice these for each
// set. Questions and sets taken off the site since are listed with a note.
// #/saved/<set id>/<question id> is savedQuestionView.
async function savedView(root, ctx) {
  if (ctx.args[0]) return savedQuestionView(root, ctx);
  document.title = `Saved questions · ${SITE_NAME}`;
  const main = h('main.wrap.saved-page', h('p.lead', 'Loading…'));
  root.replaceChildren(page(main));
  root.querySelector('.topbar-inner')?.append(searchBox().form); // SPEC 11.14
  const [loaded, changes] = await Promise.all([loadSomeSets(Object.keys(savedSets())), currentChanges()]); // the sets with saved questions
  if (!ctx.isCurrent()) return;
  const { courses } = loaded;
  const sets = new Map(withChanges(loaded.sets, changes, courses).filter(s => !s.hidden).map(s => [s.id, s]));
  const order = cachedOrder();
  let rowCount = 0; // for the ids that tell the buttons apart

  function paint() {
    const all = savedSets();
    const here = Object.keys(all).filter(id => sets.has(id)).map(id => sets.get(id));
    const gone = Object.keys(all).filter(id => !sets.has(id));
    const groups = courses.length
      ? [...courses.map(c => ({ key: c.code, title: `${c.code} ${c.name}`, sets: here.filter(s => s.course === c.code) })),
          { key: 'other', title: 'Other', sets: here.filter(s => !s.course) }]
      : [{ key: 'other', title: null, sets: here }];
    fill(main,
      h('p.crumb', h('a', { href: '#/' }, '← Home')),
      h('h1.page-title', { tabindex: '-1' }, 'Saved questions'),
      h('p.lead', 'Questions you saved in practice mode or while reviewing an exam. They\'re kept on this browser only.'),
      Object.keys(all).length ? null : [
        h('p.empty-note', 'You haven\'t saved any questions yet. In practice mode, or when you review your answers after an exam, select Save on a question to keep it here.'),
        h('div.form-actions', h('a.btn.btn-accent', { href: '#/' }, 'Home'))],
      groups.filter(g => g.sets.length).map(g => h('section.saved-class',
        g.title ? h('h2.section-title', g.title) : null,
        arrange(g.sets, s => s.id, order[g.key]?.sets, newestSet).map(s => setBlock(s, all[s.id])))),
      gone.length ? h('section.saved-class',
        h('h2.section-title', 'Not on the site right now'),
        gone.map(id => goneBlock(id, all[id]))) : null);
  }

  function setBlock(set, entry) {
    const byId = new Map(set.questions.map(q => [q.id, q]));
    const saved = newestSaved(entry);
    const shown = saved.map(([id]) => id).filter(id => byId.has(id));
    return h('section.saved-set',
      h('div.saved-set-head',
        h('div.set-info',
          set.exam ? h('p.set-exam', h('span.tag', set.exam)) : null,
          h('h3', set.title),
          h('p.set-meta', plural(saved.length, 'saved question'))),
        shown.length ? h('div.set-actions', h('button.btn.btn-accent', {
          type: 'button',
          onclick: () => begin(set, { ...DEFAULT_SETTINGS, ...PRESETS.practice, preset: 'practice', only: shown }, null, 'saved'),
        }, shown.length === 1 ? 'Practice this one' : `Practice these (${shown.length})`)) : null),
      h('ul.saved-list', saved.map(([id, at]) => savedRow(set, sample(byId.get(id)), id, at))));
  }

  // One saved question: the start of its text, its type, topic, and the day
  // it was saved. A question no longer in the set just says so.
  function savedRow(set, q, id, at) {
    const textId = `saved-text-${++rowCount}`;
    const remove = h('button.btn', { type: 'button', 'aria-describedby': textId, onclick: e => removeRow(e.currentTarget, set, id) }, 'Remove');
    const when = `Saved ${fmtDate(at, true)}`;
    if (!q) {
      return h('li.saved-item.is-gone',
        h('div.saved-info', h('p.saved-text', { id: textId }, 'This question is no longer in the set.'), h('p.set-meta', when)),
        h('div.set-actions', remove));
    }
    return h('li.saved-item',
      h('div.saved-info',
        h('p.saved-text', { id: textId }, stemStart(q)),
        h('p.set-meta', `${typeLabel(q.type)} · ${q.topic} · ${when}`)),
      h('div.set-actions',
        h('a.btn', { href: `#/saved/${encodeURIComponent(set.id)}/${encodeURIComponent(id)}`, 'aria-describedby': textId }, 'View answer'),
        remove));
  }

  // The keyboard focus goes on to the next saved question (or the one before), or to the title.
  function removeRow(button, set, id) {
    const at = [...main.querySelectorAll('.saved-item')].indexOf(button.closest('.saved-item'));
    setSaved(set.id, set.title, id, false);
    paint();
    const rows = [...main.querySelectorAll('.saved-item')];
    (rows[Math.min(at, rows.length - 1)]?.querySelector('.btn') ?? main.querySelector('.page-title')).focus();
    toast('Removed from your saved questions.');
  }

  // A set that's been taken off the site (or hidden by the host) since.
  function goneBlock(setId, entry) {
    return h('section.saved-set.is-gone',
      h('div.saved-set-head',
        h('div.set-info',
          h('h3', entry.title || setId),
          h('p.set-meta', `${plural(newestSaved(entry).length, 'saved question')} · This set isn't on the site right now.`)),
        h('div.set-actions', h('button.btn', {
          type: 'button',
          onclick: () => {
            forgetSet(setId);
            paint();
            main.querySelector('.page-title').focus();
            toast('Removed from your saved questions.');
          },
        }, 'Remove'))));
  }

  paint();
}

// #/saved/<set id>/<question id>: a set's saved questions one at a time,
// newest first, starting at that question. Like review mode: the question with
// its answer key and rationale, Save (to remove it from the list), and free
// Previous and Next. The link follows the question shown, so a reload stays on it.
async function savedQuestionView(root, { args, isCurrent }) {
  const [setId, startId] = args;
  root.replaceChildren(page(h('main.wrap.plain-page', h('p.lead', 'Loading…'))));
  const [loaded, changes] = await Promise.all([loadSomeSets([setId]), currentChanges()]);
  if (!isCurrent()) return;
  const set = withChanges(loaded.sets, changes, loaded.courses).find(s => s.id === setId && !s.hidden);
  const byId = new Map((set?.questions ?? []).map(q => [q.id, q]));
  // A question with changing numbers shows one fixed sample of them (vary.js).
  const list = newestSaved(savedSets()[setId]).map(([id]) => sample(byId.get(id))).filter(Boolean);
  if (!list.length) {
    document.title = `Saved questions · ${SITE_NAME}`;
    fill(root, page(h('main.wrap.plain-page',
      h('h1.page-title', 'Nothing to show'),
      h('p.lead', 'This question isn\'t in your saved questions, or it\'s no longer on the site.'),
      h('div.form-actions', h('a.btn.btn-accent', { href: '#/saved' }, 'Saved questions')))));
    return;
  }
  let index = Math.max(0, list.findIndex(q => q.id === startId));
  const tabs = new Map();
  const counter = h('h1.q-counter', { tabindex: '-1' });
  const question = h('section.question');
  const prevBtn = h('button.btn.btn-nav', { type: 'button', onclick: () => go(index - 1) }, 'Previous');
  const saver = saveButton();
  const nextBtn = h('button.btn-continue', {
    type: 'button',
    onclick: () => {
      if (index < list.length - 1) go(index + 1);
      else location.hash = '#/saved';
    },
  }, 'Next');
  const actions = h('div.exam-actions', h('div.nav-left', prevBtn, saver.el), nextBtn);
  const area = questionArea(question, set.cases ?? {}, { get: key => tabs.get(key) ?? 0, set: (key, i) => tabs.set(key, i) });

  root.replaceChildren(h('div.page.exam.review',
    siteHeader({ title: set.title, onClose: () => (location.hash = '#/saved'), link: false }),
    h('main.wrap',
      h('div.info-row',
        h('div.counter-wrap', counter, h('span.mode-tag', 'Saved questions')),
        h('div.info-tools', h('a.btn', { href: '#/saved' }, 'Back to saved questions'))),
      question),
    siteFooter()));

  function go(i) {
    index = i;
    show(true);
  }

  function show(moveFocus) {
    const q = list[index];
    const key = keyResponse(q);
    counter.textContent = `Question: ${index + 1} of ${list.length}`;
    document.title = `Saved questions · ${set.title}`;
    prevBtn.hidden = index === 0;
    nextBtn.textContent = index === list.length - 1 ? 'Finish' : 'Next';
    saver.show(set.id, set.title, q.id);
    history.replaceState(history.state, '', `#/saved/${encodeURIComponent(set.id)}/${encodeURIComponent(q.id)}`);
    area.show(q, [
      ...questionParts(q, { response: key, review: true, answerKey: true }),
      feedbackPanel(q, key, { answerKey: true, report: set.id }),
      actions,
    ]);
    if (moveFocus) {
      window.scrollTo(0, 0);
      counter.focus({ preventScroll: true });
    }
  }

  show(false);
}

// ---------- router ----------

// #/stats-off and #/stats-on (README "Usage stats"): whether this browser's
// visits count. Not linked anywhere; the host's sign-in turns it off too.
// #/debrief/<id> (SPEC 11.10): the debrief's form, for students who took the real exam.
async function debriefView(root, { args, isCurrent }) {
  const main = h('main.wrap.plain-page.debrief-page', h('p.lead', 'Loading…'));
  root.replaceChildren(page(main));
  await debriefPage(main, args[0], { isCurrent });
}

function statsView(root, on) {
  countThisBrowser(on);
  document.title = `Usage stats · ${SITE_NAME}`;
  fill(root, page(h('main.wrap.plain-page',
    h('h1.page-title', 'Usage stats'),
    h('p.lead', thisBrowserCounts()
      ? 'Visits on this browser count in the site\'s anonymous usage stats again.'
      : 'Visits on this browser don\'t count in the site\'s anonymous usage stats.'),
    h('div.form-actions',
      h('a.btn.btn-accent', { href: '#/' }, 'Home'),
      h('a.btn', { href: thisBrowserCounts() ? '#/stats-off' : '#/stats-on' }, thisBrowserCounts() ? 'Don\'t count them' : 'Count them again')))));
}

const routes = {
  '': homeView, class: homeView, setup: setupView, exam: examView, results: resultsView, review: reviewView, saved: savedView, group: groupView, host: hostView,
  debrief: debriefView,
  search: (root, ctx) => searchView(root, ctx, { page, begin, guideRow }),
  'stats-off': root => statsView(root, false), 'stats-on': root => statsView(root, true),
};
const UNCOUNTED = new Set(['host', 'stats-off', 'stats-on']); // the host's pages, and the stats switch
let cleanup = null;
let routeCount = 0;

async function route() {
  if (keepPage(location.hash)) return; // an unfinished exam that the back button tried to leave (it asks first)
  if (typeof cleanup === 'function') cleanup();
  cleanup = null;
  const id = ++routeCount;
  const [name = '', ...args] = location.hash.replace(/^#\/?/, '').split('/').map(decodeURIComponent);
  const view = routes[name] ?? homeView;
  window.scrollTo(0, 0);
  const done = await view(app, { args, isCurrent: () => id === routeCount });
  if (id === routeCount && typeof done === 'function') cleanup = done;
  else if (typeof done === 'function') done();
  // One page view per page change, counted as a path: "/", "/class/NU1120", "/exam".
  // A saved question's page counts as its set's: "/saved/<set id>". The search page counts as "/search", without the
  // words typed (they go only to the host's Searches page, SPEC 11.14).
  const counted = name === 'saved' ? args.slice(0, 1) : name === 'search' ? [] : args;
  if (id === routeCount && !UNCOUNTED.has(name)) trackPage(`/${[name, ...counted].filter(Boolean).map(encodeURIComponent).join('/')}`);
}

addEventListener('hashchange', route);
// iPhones show a pressed button's look (:active) only on pages that listen for touches.
document.addEventListener('touchstart', () => {}, { passive: true });
route();
