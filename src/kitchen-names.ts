/**
 * The plain name of a thing to buy (docs/kitchen.md "One plain name").
 *
 * "Boneless skinless chicken breasts", "3 cloves garlic, minced" and "garlic
 * cloves" are what a recipe says; "chicken breasts" and "garlic" are what
 * goes in the basket. These rules take the cutting, the state and the size
 * off a name, and nothing else (sizes only off foods: a small trash bag is not
 * a large one): a word that makes a different product (bone-in,
 * salted, brown, canned, dried, smoked, low-sodium) always stays. Where a word
 * means one or the other depending on the food (diced tomatoes are a can,
 * diced onion is an onion) it is only taken off for the foods listed here.
 *
 * Pure, and the only place with such rules: the list, the catalogue, the
 * Claude matcher and the Alexa mirror all ask here. Synonyms ("scallions" =
 * "green onions") are not rules: they are aliases in the catalogue.
 */

const words = (s: string) => s.split(' ').filter(Boolean);
const set = (s: string) => new Set(words(s.replace(/\s+/g, ' ').trim()));

/** Simple singular of one word: "tomatoes" → "tomato". */
const singular = (w: string) => {
  if (w.length <= 3) return w;
  if (/ies$/.test(w)) return w.slice(0, -3) + 'y';
  if (/(oes|ches|shes|sses|xes)$/.test(w)) return w.slice(0, -2);
  if (/[^s]s$/.test(w)) return w.slice(0, -1);
  return w;
};

/** Size, freshness and grade: dropped from the name, worth keeping as a note. */
const NOTED = set('organic natural fresh large small medium jumbo extra extra-large ripe big generic bulk lean free-range cage-free medium-size medium-sized large-size store-bought');
const NOTED_PHRASES = ['store brand', 'name brand', 'family size', 'value pack', 'free range', 'cage free'];

/** Size and freshness words that do not decide whether two names of a food are the same. */
const FILLER = set('large small medium extra fresh ripe big jumbo');
/** The noted words that go only for a known food (`isFood`): "small" and "large" trash bags are two things to buy. */
const FOOD_ONLY = set('natural fresh large small medium jumbo extra extra-large ripe big medium-size medium-sized large-size family value');

/** Where a size or freshness word is part of the product's own name: [word, what follows it]. */
const PART_OF_NAME: Array<[string, RegExp]> = [
  ['fresh', /^(mozzarella|pasta|ravioli|tortellini|gnocchi)\b/],
  ['extra', /^(virgin|firm|sharp|wide|light)\b/],
  ['large', /^curd\b/],
  ['small', /^curd\b/],
  ['medium', /^(curd|grain|cheddar|salsa|roast)\b/],
  ['jumbo', /\bshells?\b/],
  ['natural', /^(gas|bliss|balance)\b/],
  // Brands.
  ['fresh', /^(step|express|gourmet|cravings)\b/],
  ['big', /^(red|k|mac|league)\b/],
  ['organic', /^(valley|girl|india)\b/],
];
const partOfName = (word: string, rest: string) => PART_OF_NAME.some(([w, re]) => w === word && re.test(rest));

/** What was done to it in the kitchen; no shop sells it that way. Dropped without a note. */
const STATE = set(`softened melted packed beaten sifted peeled unpeeled divided chilled heaping heaped scant squeezed washed
  rinsed drained trimmed deseeded thawed cubed quartered julienned deveined`);
/** How a state or cut was done: dropped only together with the word it goes with. */
const ADVERB = set('firmly loosely lightly finely roughly coarsely freshly thinly thickly very well fresh coarse fine');
/** Cuts: dropped only for the foods in `cutOk`. */
const CUT = set('chopped minced diced sliced grated shredded halved torn crushed crumbled smashed shaved');
/** The cuts shops also sell, so worth a note ("cheddar", shredded). */
const CUT_NOTED = set('shredded sliced grated crumbled shaved');

const HERBS = set('basil parsley cilantro coriander mint dill thyme rosemary oregano sage tarragon chive');
const CUT_VEG = set(`garlic onion shallot scallion leek jalapeno serrano poblano celery carrot potato ginger mushroom cucumber zucchini
  courgette cabbage lettuce kale spinach avocado lemon lime apple zest eggplant radish fennel lemongrass bacon pancetta herb`);
const CHEESES = set('parmesan parmigiano mozzarella cheddar feta ricotta gruyere provolone cheese asiago gouda havarti pecorino romano');
const NUTS = set('walnut pecan peanut hazelnut pistachio cashew macadamia nut');
const PEPPER_KINDS = set('bell red green yellow orange jalapeno serrano poblano sweet chili chile banana');
/** Spices sold ground; the whole kind says so ("whole nutmeg", "cinnamon sticks"). */
const SPICES = set('pepper cumin cinnamon paprika turmeric nutmeg cayenne allspice cardamom');
const POULTRY = set('chicken turkey duck');
const FISH = set('salmon cod tilapia halibut trout haddock mahi snapper bass tuna fish');
/** Foods sold both fresh and in a can: "1 can tomatoes" is not tomatoes. */
const ALSO_CANNED = set(`tomato corn pineapple peach pear mushroom pumpkin pea carrot potato cherry chicken salmon crab clam asparagus
  spinach beet apricot mango jalapeno artichoke`);

/** Foods whose size and freshness a shopper does not look for, by their last word. What is not here keeps those words. */
const FOODS = new Set([...HERBS, ...CUT_VEG, ...CHEESES, ...NUTS, ...SPICES, ...POULTRY, ...FISH, ...ALSO_CANNED, ...set(`egg yolk clove leaf leave
  almond arugula aubergine banana bean berry blueberry blackberry raspberry strawberry cranberry beef bread broccoli cauliflower bun butter cantaloupe
  chile chili chilli breast thigh wing leg drumstick tenderloin loin fillet filet steak roast rib chop pork lamb ham sausage shrimp prawn scallop
  lobster mussel oyster date fig fruit grape grapefruit juice kiwi macaroni melon milk nectarine noodle okra olive orange papaya parsnip pepper pickle
  plum pomegranate raisin rhubarb rocket salad salsa spaghetti sprout squash tangerine turnip vegetable watermelon yam yogurt`)]);
FOODS.delete('nut'); // also hardware
/** Not food, whatever the last word is ("large gloves, orange"). */
const GOODS = set(`bag glove diaper bandage battery pan plate bowl cup lid filter foil wipe towel napkin tissue box container candle bulb sponge
  litter dog cat pet baby soap shampoo lotion detergent cleaner scent scented toothpaste gum plant seed`);

/** Is this surely a food? Its last word says so, cuts and sizes aside. */
function isFood(all: string[]): boolean {
  const w = all.map((x) => singular(deaccent(x)));
  if (w.some((x) => GOODS.has(x))) return false;
  const rest = w.filter((x, i) => !CUT.has(all[i]!) && !STATE.has(all[i]!) && !ADVERB.has(all[i]!) && !NOTED.has(all[i]!));
  const last = rest.at(-1) ?? '';
  return FOODS.has(last) || (last === 'white' && rest.at(-2) === 'egg');
}

/** Words that, joined by "and" or "&", still describe one thing ("boneless & skinless", "peeled and diced"). */
const joins = (w: string) => STATE.has(w) || CUT.has(w) || w === 'boneless' || w === 'skinless' || w === 'cored' || w === 'seeded' || w === 'stemmed';

/** Two or more things in one line: nobody can say which one to buy, so the words stay. */
const COMPOUND = /\b(or|and|with|and\/or)\b|[/+&]/;

/** Ends of a line that say what it is for, not what it is. */
const TAIL = new RegExp(String.raw`[\s,;-]+(?:(?:plus|and) (?:more|extra)\b.*|for (?:the )?(?:topping|toppings|frying|dusting|garnish|garnishing|serving|greasing|brushing|sprinkling|drizzling|rolling|cooking|coating|dipping|sauteing|the pan)\b.*|see notes?|to taste|as needed|if (?:needed|desired)|at room temperature|room temperature|divided|optional)$`);

const CONTAINERS: Record<string, string | null> = { can: 'can', cans: 'can', tin: 'can', jar: 'jar', jars: 'jar', package: 'package', packages: 'package', pkg: 'package', packet: 'package', bunch: 'bunch', bunches: 'bunch', head: 'head', heads: 'head', container: null, containers: null, carton: null };
/** "can opener", "jar lids": the container is the thing. */
const NOT_A_CONTAINER = /^(opener|lid|label|strap|gasket|lamp|light|band|phone|set|rack|koozie|liner)s?\b/;

const deaccent = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');

/** Name key for merging: lower case, no punctuation or accents, simple singular. "Tomatoes" = "tomato". */
export function nameKey(name: string): string {
  const all = deaccent(String(name ?? '')).toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim().split(' ');
  const food = isFood(all);
  return all
    .filter((w, i) => !(food && FILLER.has(w) && i < all.length - 1 && !partOfName(w, all.slice(i + 1).join(' '))))
    .map(singular).join(' ');
}

export interface PlainName {
  name: string;
  /** Dropped words worth keeping as a note: ["organic", "large"]. */
  attrs: string[];
  /** What the words counted, when they said so: "garlic cloves" → clove, "can tomatoes" → can. */
  unit: string | null;
}

/** "Organic large eggs" → eggs. The text itself when there is nothing to take off; never stripped to nothing. */
export function plainName(text: string): PlainName {
  const original = String(text ?? '').replace(/\s+/g, ' ').trim();
  let s = original.toLowerCase();
  const attrs: string[] = [];
  let unit: string | null = null;
  // Each rule can uncover the next one ("fat garlic cloves, minced"), so go on until nothing changes.
  for (let before = ''; before !== s;) {
    before = s;
    const r = pass(s, attrs);
    s = r.name; unit = r.unit ?? unit;
  }
  if (s === original.toLowerCase() || !s) return { name: original, attrs: [], unit: null };
  return { name: unit === 'can' ? canned(s) : s, attrs: [...new Set(attrs)], unit };
}

/** Something also sold fresh is "canned …" when it comes in cans: that is another shelf. */
const canned = (name: string) => (!name.includes(' ') && ALSO_CANNED.has(singular(name.toLowerCase())) ? `canned ${name.toLowerCase()}` : name);

function pass(input: string, attrs: string[]): { name: string; unit: string | null } {
  let s = input.replace(/\.$/, '');
  const tail = s.replace(TAIL, '');
  if (tail) s = tail;
  s = s.replace(/([a-z]+),? (?:&|and) ([a-z]+)/g, (m, a, b) => (joins(a) && joins(b) ? `${a} ${b}` : m));
  s = s.replace(/^boneless[-/,] ?skinless\b/, 'boneless skinless');
  if (COMPOUND.test(s)) return { name: s, unit: null };

  const food = isFood(words(s.replace(/,(?= |$)/g, '')));
  for (const p of NOTED_PHRASES) {
    if (!food && FOOD_ONLY.has(p.split(' ')[0]!)) continue;
    const re = new RegExp(`(^| )${p}(?= |$)`);
    const rest = s.replace(re, ' ').trim();
    if (rest && rest !== s) { s = rest; attrs.push(p); }
  }
  s = s.replace(/^(\d+ ?%) lean (?=\S)/, (_m, pct) => { attrs.push(`${pct.replace(' ', '')} lean`); return ''; });

  const w = words(s.replace(/,(?= |$)/g, '').replace(/^pkg\. /, 'pkg '));
  const has = (group: Set<string>) => w.some((x) => group.has(singular(deaccent(x))));
  const head = singular(deaccent(w.filter((x) => !CUT.has(x) && !STATE.has(x) && !ADVERB.has(x)).at(-1) ?? ''));
  let unit: string | null = null;

  /* containers and counts in front or behind */
  if (w.length > 1 && w[0]! in CONTAINERS && !NOT_A_CONTAINER.test(w.slice(1).join(' '))) {
    unit = CONTAINERS[w[0]!]!; w.shift();
    if (w[0] === 'of' && w.length > 1) w.shift();
  }
  const counted = (word: RegExp, thing: string, u: string) => {
    const t = w.findIndex((x) => x === thing);
    if (t < 0) return;
    if (w[t + 1] && word.test(w[t + 1]!)) { w.splice(t + 1, 1); unit = u; }
    else if (t >= 2 && w[t - 1] === 'of' && word.test(w[t - 2]!)) { w.splice(t - 2, 2); unit = u; }
    else if (t >= 1 && word.test(w[t - 1]!)) { w.splice(t - 1, 1); unit = u; }
  };
  counted(/^cloves?$/, 'garlic', 'clove');
  counted(/^(stalks?|ribs?|sticks?)$/, 'celery', 'stalk');
  const last = () => singular(w.at(-1) ?? '');
  if (w.length > 1 && /^(leaf|leave)$/.test(last()) && HERBS.has(singular(w.at(-2)!))) w.pop();
  if (w.length > 1 && /^sprigs?$/.test(w[0]!) && HERBS.has(last())) { w.shift(); if (w[0] === 'of') w.shift(); unit = 'sprig'; }

  /* words that go */
  const bones = w.some((x) => x === 'bone-in' || x === 'skin-on') || /\b(bone in|skin on)\b/.test(w.join(' '));
  const cutOk = (cut: string) => {
    const before = singular(deaccent(w.filter((x) => !CUT.has(x) && !ADVERB.has(x) && !STATE.has(x)).at(-2) ?? ''));
    if (head === 'pepper') return PEPPER_KINDS.has(before) && cut !== 'crushed';
    if (head === 'tomato') return /^(cherry|grape|roma|plum|heirloom)$/.test(before) && cut !== 'crushed';
    if (NUTS.has(head)) return cut === 'chopped';
    // "Shredded cheese" and "shredded mexican cheese" are bags of their own.
    if (head === 'cheese' && /^(|cheese|mexican|italian|taco|blend)$/.test(before)) return false;
    return HERBS.has(head) || CUT_VEG.has(head) || CHEESES.has(head);
  };
  const goes = (x: string, i: number): 'drop' | 'note' | null => {
    const after = w.slice(i + 1).join(' ');
    if (STATE.has(x)) return 'drop';
    if (CUT.has(x)) return cutOk(x) ? (CUT_NOTED.has(x) && (CHEESES.has(head) || x === 'shredded') && !/^(freshly|finely|thinly|fresh)$/.test(w[i - 1] ?? '') ? 'note' : 'drop') : null;
    if (x === 'boneless' || x === 'skinless') return !bones && (has(POULTRY) || (x === 'skinless' && has(FISH))) ? 'note' : null;
    if ((x === 'ground' || x === 'cracked') && SPICES.has(head) && after) return 'drop';
    if (x === 'soft' && head === 'butter') return 'drop';
    if ((x === 'cold' || x === 'warm') && /^(butter|milk|water|cream|egg|buttermilk)$/.test(head)) return 'drop';
    if (x === 'fat' && head === 'garlic') return 'drop';
    if (x === 'lean') return /^(ground|beef|turkey|pork|steak)\b/.test(after) ? 'note' : null;
    if (/^(cooked|uncooked|steamed)$/.test(x) && /^(rice|pasta|noodle|quinoa|spaghetti|macaroni)$/.test(head)) return 'drop';
    if (x === 'hot' && /^(cooked|steamed)\b/.test(after)) return 'drop';
    if (NOTED.has(x)) return partOfName(x, after) || (!food && FOOD_ONLY.has(x)) ? null : 'note';
    return null;
  };
  const verdict = w.map(goes);
  // "finely" goes with "chopped"; "finely" before a word that stays, stays too.
  for (let i = w.length - 2; i >= 0; i--) {
    if (ADVERB.has(w[i]!) && verdict[i + 1] && !NOTED.has(w[i + 1]!) && (verdict[i] === null || w[i] === 'fresh') && !/^(boneless|skinless)$/.test(w[i + 1]!)) verdict[i] = 'drop';
  }
  if (verdict.every(Boolean)) return { name: s, unit: null }; // nothing would be left
  w.forEach((x, i) => { if (verdict[i] === 'note') attrs.push(x); });
  const left = w.filter((_, i) => !verdict[i]);

  // "parmesan cheese" is parmesan.
  if (left.length > 1 && left.at(-1) === 'cheese' && (CHEESES.has(left.at(-2)!) || /\b(monterey|pepper) jack cheese$/.test(left.join(' ')))) left.pop();
  return { name: left.join(' '), unit };
}

const SIZE = /^(?:(?:extra[- ])?(?:small|medium|large)|jumbo|family size|size \w+|x{0,3}[sl]|m)$/i;

/** A size said behind something that is not food is part of its name: "gloves", ["large", "blue"] → "large gloves", ["blue"]. */
export function sizeFirst(name: string, notes: string[]): { name: string; notes: string[] } {
  const size = notes.filter((n) => SIZE.test(n));
  if (!size.length || isFood(words(name.toLowerCase()))) return { name, notes };
  return { name: [...size, name].join(' '), notes: notes.filter((n) => !SIZE.test(n)) };
}

export interface PlainLine { name: string; qty: number | null; unit: string | null; attrs: string[] }

/**
 * A list line under its plain name. A unit the words gave ("garlic cloves") is
 * used only when the line had none.
 */
export function plainLine(l: { name: string; qty?: number | null; unit?: string | null }): PlainLine {
  const p = plainName(l.name);
  let qty = l.qty ?? null;
  let unit = l.unit ?? null;
  const counts = unit === null || unit === 'piece';
  // "garlic cloves" without a number is garlic; "can tomatoes" is one can.
  if (p.unit && counts && (qty !== null || p.unit === 'can' || p.unit === 'jar')) { unit = p.unit; qty = qty ?? 1; }
  return { name: unit === 'can' ? canned(p.name) : p.name, qty, unit, attrs: p.attrs };
}

/** Notes put together, each said once; null when there is nothing to say. */
export function joinNotes(...notes: Array<string | null | undefined>): string | null {
  const out: string[] = [];
  for (const n of notes) {
    for (const part of String(n ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
      if (!out.some((o) => o.toLowerCase() === part.toLowerCase())) out.push(part);
    }
  }
  return out.join(', ').slice(0, 200) || null;
}
