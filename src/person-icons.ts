/**
 * Map icons: each household member picks the emoji that stands for them on
 * the Map tab (and in their place-alert pushes), plus an optional accent
 * colour. The accent is stored as `ring` — the name it had when markers sat
 * inside a coloured ring — and is now only a small coloured dot on the name
 * label and the selection glow; the column and API field keep the old name so
 * every stored value keeps working.
 *
 * THE CATALOG IS HERE AND ONLY HERE. The browser never carries its own copy:
 * every /api/v1/people row is served with its resolved `icon` (id + emoji) and
 * `ring` (key + hue), and the chooser fetches the whole catalog from
 * GET /api/v1/people/icons. An id the catalog does not know (an older row, an
 * icon retired since) resolves to null — the marker falls back to initials
 * rather than drawing nothing.
 *
 * Emoji, not image files: no assets to ship or licence, crisp at every size
 * on every device, and the same character can go straight into a push.
 *
 * STORAGE is one row per person in casa.db, `CREATE TABLE IF NOT EXISTS`, so
 * an existing database migrates in place by gaining an empty table. No row
 * means "never chose": initials and the positional hue, exactly as before.
 */
import Database from 'better-sqlite3';
import { join } from 'node:path';

export interface IconDef { id: string; emoji: string; label: string; cat: IconCat; tags?: string }
export type IconCat = 'people' | 'places' | 'animals' | 'vehicles' | 'food' | 'sports' | 'space' | 'weather' | 'symbols' | 'faces';

export const ICON_CATS: ReadonlyArray<{ key: IconCat; word: string }> = [
  { key: 'people', word: 'People' },
  { key: 'animals', word: 'Animals' },
  { key: 'vehicles', word: 'Vehicles' },
  { key: 'food', word: 'Food' },
  { key: 'sports', word: 'Sports' },
  { key: 'space', word: 'Space' },
  { key: 'weather', word: 'Weather' },
  { key: 'symbols', word: 'Symbols' },
  { key: 'faces', word: 'Faces' },
  { key: 'places', word: 'Places' },
];

const I = (cat: IconCat, id: string, emoji: string, label: string, tags = ''): IconDef => ({ id, emoji, label, cat, tags });

/** Order is display order. Ids are permanent: rename the label, never the id. */
export const ICONS: readonly IconDef[] = [
  I('animals', 'dog', '🐶', 'Dog', 'puppy pet'),
  I('animals', 'cat', '🐱', 'Cat', 'kitty pet'),
  I('animals', 'fox', '🦊', 'Fox'),
  I('animals', 'bear', '🐻', 'Bear'),
  I('animals', 'panda', '🐼', 'Panda'),
  I('animals', 'koala', '🐨', 'Koala'),
  I('animals', 'tiger', '🐯', 'Tiger'),
  I('animals', 'lion', '🦁', 'Lion'),
  I('animals', 'frog', '🐸', 'Frog'),
  I('animals', 'monkey', '🐵', 'Monkey'),
  I('animals', 'unicorn', '🦄', 'Unicorn', 'magic horse'),
  I('animals', 'penguin', '🐧', 'Penguin', 'bird'),
  I('animals', 'owl', '🦉', 'Owl', 'bird'),
  I('animals', 'octopus', '🐙', 'Octopus', 'sea'),
  I('animals', 'turtle', '🐢', 'Turtle', 'slow'),
  I('animals', 'bee', '🐝', 'Bee', 'bug'),
  I('animals', 'butterfly', '🦋', 'Butterfly', 'bug'),
  I('animals', 'dino', '🦖', 'Dinosaur', 't-rex'),
  I('animals', 'paw', '🐾', 'Paw prints', 'pet dog cat'),
  I('animals', 'hound', '🐕', 'Hound', 'dog pet walk'),
  I('animals', 'poodle', '🐩', 'Poodle', 'dog pet'),
  I('animals', 'guidedog', '🦮', 'Guide dog', 'dog pet walk'),
  I('animals', 'servicedog', '🐕‍🦺', 'Service dog', 'dog pet vest'),
  I('animals', 'bone', '🦴', 'Bone', 'dog pet treat'),
  I('animals', 'cat2', '🐈', 'Cat walking', 'kitty pet'),
  I('animals', 'blackcat', '🐈‍⬛', 'Black cat', 'kitty pet'),
  I('animals', 'bunny', '🐰', 'Bunny', 'rabbit pet'),
  I('animals', 'hamster', '🐹', 'Hamster', 'pet'),
  I('animals', 'horse', '🐴', 'Horse', 'pony pet'),
  I('animals', 'chick', '🐥', 'Chick', 'bird pet'),
  I('animals', 'cow', '🐮', 'Cow'),
  I('animals', 'pig', '🐷', 'Pig'),
  I('animals', 'mouse', '🐭', 'Mouse'),
  I('animals', 'wolf', '🐺', 'Wolf'),
  I('animals', 'boar', '🐗', 'Boar'),
  I('animals', 'zebra', '🦓', 'Zebra'),
  I('animals', 'giraffe', '🦒', 'Giraffe'),
  I('animals', 'elephant', '🐘', 'Elephant'),
  I('animals', 'rhino', '🦏', 'Rhino'),
  I('animals', 'hippo', '🦛', 'Hippo'),
  I('animals', 'kangaroo', '🦘', 'Kangaroo'),
  I('animals', 'sloth', '🦥', 'Sloth', 'slow'),
  I('animals', 'otter', '🦦', 'Otter'),
  I('animals', 'raccoon', '🦝', 'Raccoon'),
  I('animals', 'hedgehog', '🦔', 'Hedgehog'),
  I('animals', 'bat', '🦇', 'Bat'),
  I('animals', 'eagle', '🦅', 'Eagle', 'bird'),
  I('animals', 'duck', '🦆', 'Duck', 'bird'),
  I('animals', 'swan', '🦢', 'Swan', 'bird'),
  I('animals', 'flamingo', '🦩', 'Flamingo', 'bird'),
  I('animals', 'peacock', '🦚', 'Peacock', 'bird'),
  I('animals', 'parrot', '🦜', 'Parrot', 'bird'),
  I('animals', 'rooster', '🐓', 'Rooster', 'chicken'),
  I('animals', 'dolphin', '🐬', 'Dolphin', 'sea'),
  I('animals', 'whale', '🐳', 'Whale', 'sea'),
  I('animals', 'shark', '🦈', 'Shark', 'sea'),
  I('animals', 'fish', '🐠', 'Fish', 'sea'),
  I('animals', 'crab', '🦀', 'Crab', 'sea'),
  I('animals', 'snail', '🐌', 'Snail', 'slow'),
  I('animals', 'ladybug', '🐞', 'Ladybug', 'bug'),
  I('animals', 'spider', '🕷️', 'Spider', 'bug'),
  I('animals', 'snake', '🐍', 'Snake'),
  I('animals', 'croc', '🐊', 'Crocodile'),
  I('animals', 'dragon', '🐉', 'Dragon', 'fantasy'),
  I('animals', 'sauropod', '🦕', 'Long-neck dino', 'dinosaur'),
  I('animals', 'camel', '🐫', 'Camel'),
  I('animals', 'llama', '🦙', 'Llama'),
  I('vehicles', 'car', '🚗', 'Car', 'drive'),
  I('vehicles', 'racecar', '🏎️', 'Race car', 'fast'),
  I('vehicles', 'truck', '🛻', 'Pickup', 'truck'),
  I('vehicles', 'bus', '🚌', 'Bus'),
  I('vehicles', 'bike', '🚲', 'Bike', 'bicycle'),
  I('vehicles', 'scooter', '🛵', 'Scooter', 'moped'),
  I('vehicles', 'motorcycle', '🏍️', 'Motorcycle'),
  I('vehicles', 'plane', '✈️', 'Plane', 'fly airport'),
  I('vehicles', 'helicopter', '🚁', 'Helicopter'),
  I('vehicles', 'boat', '⛵', 'Sailboat', 'sea'),
  I('vehicles', 'train', '🚂', 'Train', 'locomotive'),
  I('vehicles', 'taxi', '🚕', 'Taxi', 'cab'),
  I('vehicles', 'suv', '🚙', 'SUV'),
  I('vehicles', 'van', '🚐', 'Van', 'minivan'),
  I('vehicles', 'tractor', '🚜', 'Tractor', 'farm'),
  I('vehicles', 'firetruck', '🚒', 'Fire truck'),
  I('vehicles', 'ambulance', '🚑', 'Ambulance'),
  I('vehicles', 'police', '🚓', 'Police car'),
  I('vehicles', 'delivery', '🚚', 'Delivery truck'),
  I('vehicles', 'semi', '🚛', 'Big rig', 'truck'),
  I('vehicles', 'tram', '🚋', 'Tram'),
  I('vehicles', 'metro', '🚇', 'Metro', 'subway'),
  I('vehicles', 'bullet', '🚄', 'Bullet train', 'fast'),
  I('vehicles', 'canoe', '🛶', 'Canoe', 'sea'),
  I('vehicles', 'ship', '🚢', 'Ship', 'sea'),
  I('vehicles', 'speedboat', '🚤', 'Speedboat', 'sea'),
  I('vehicles', 'airplane2', '🛩️', 'Small plane', 'fly'),
  I('vehicles', 'balloon', '🎈', 'Balloon'),
  I('vehicles', 'parachute', '🪂', 'Parachute'),
  I('vehicles', 'kicksc', '🛴', 'Kick scooter'),
  I('vehicles', 'rollerskate', '🛼', 'Roller skate'),
  I('vehicles', 'cablecar', '🚠', 'Cable car'),
  I('food', 'pizza', '🍕', 'Pizza'),
  I('food', 'taco', '🌮', 'Taco'),
  I('food', 'burger', '🍔', 'Burger'),
  I('food', 'donut', '🍩', 'Donut', 'doughnut'),
  I('food', 'icecream', '🍦', 'Ice cream'),
  I('food', 'avocado', '🥑', 'Avocado'),
  I('food', 'strawberry', '🍓', 'Strawberry', 'fruit'),
  I('food', 'coffee', '☕', 'Coffee', 'tea'),
  I('food', 'cupcake', '🧁', 'Cupcake', 'cake'),
  I('food', 'apple', '🍎', 'Apple', 'fruit'),
  I('food', 'banana', '🍌', 'Banana', 'fruit'),
  I('food', 'cherry', '🍒', 'Cherries', 'fruit'),
  I('food', 'lemon', '🍋', 'Lemon', 'fruit'),
  I('food', 'peach', '🍑', 'Peach', 'fruit'),
  I('food', 'watermelon', '🍉', 'Watermelon', 'fruit'),
  I('food', 'grapes', '🍇', 'Grapes', 'fruit'),
  I('food', 'pineapple', '🍍', 'Pineapple', 'fruit'),
  I('food', 'mango', '🥭', 'Mango', 'fruit'),
  I('food', 'coconut', '🥥', 'Coconut'),
  I('food', 'carrot', '🥕', 'Carrot', 'veg'),
  I('food', 'corn', '🌽', 'Corn', 'veg'),
  I('food', 'broccoli', '🥦', 'Broccoli', 'veg'),
  I('food', 'chili', '🌶️', 'Hot pepper', 'spicy'),
  I('food', 'pretzel', '🥨', 'Pretzel'),
  I('food', 'croissant', '🥐', 'Croissant', 'bread'),
  I('food', 'pancakes', '🥞', 'Pancakes', 'breakfast'),
  I('food', 'bacon', '🥓', 'Bacon'),
  I('food', 'fries', '🍟', 'Fries'),
  I('food', 'hotdog', '🌭', 'Hot dog'),
  I('food', 'sushi', '🍣', 'Sushi'),
  I('food', 'ramen', '🍜', 'Ramen', 'noodles'),
  I('food', 'popcorn', '🍿', 'Popcorn', 'movie'),
  I('food', 'cookie', '🍪', 'Cookie'),
  I('food', 'birthdaycake', '🎂', 'Birthday cake'),
  I('food', 'chocolate', '🍫', 'Chocolate'),
  I('food', 'lollipop', '🍭', 'Lollipop', 'candy'),
  I('food', 'beer', '🍺', 'Beer'),
  I('food', 'wine', '🍷', 'Wine'),
  I('food', 'boba', '🧋', 'Bubble tea', 'boba'),
  I('food', 'cheese', '🧀', 'Cheese'),
  I('sports', 'soccer', '⚽', 'Soccer', 'football'),
  I('sports', 'basketball', '🏀', 'Basketball'),
  I('sports', 'football', '🏈', 'Football'),
  I('sports', 'baseball', '⚾', 'Baseball'),
  I('sports', 'tennis', '🎾', 'Tennis'),
  I('sports', 'golf', '⛳', 'Golf'),
  I('sports', 'swim', '🏊', 'Swimming', 'pool'),
  I('sports', 'run', '🏃', 'Running', 'jog'),
  I('sports', 'weights', '🏋️', 'Weights', 'gym lift'),
  I('sports', 'skate', '🛹', 'Skateboard'),
  I('sports', 'ski', '⛷️', 'Skiing', 'snow'),
  I('sports', 'volleyball', '🏐', 'Volleyball'),
  I('sports', 'rugby', '🏉', 'Rugby'),
  I('sports', 'pingpong', '🏓', 'Ping pong', 'table tennis'),
  I('sports', 'hockey', '🏒', 'Hockey'),
  I('sports', 'boxing', '🥊', 'Boxing'),
  I('sports', 'martial', '🥋', 'Martial arts', 'karate'),
  I('sports', 'archery', '🏹', 'Archery', 'bow'),
  I('sports', 'bowling', '🎳', 'Bowling'),
  I('sports', 'dart', '🎯', 'Bullseye', 'darts'),
  I('sports', 'trophy', '🏆', 'Trophy', 'win'),
  I('sports', 'medal', '🥇', 'Gold medal', 'win'),
  I('sports', 'surf', '🏄', 'Surfing', 'wave'),
  I('sports', 'rowing', '🚣', 'Rowing'),
  I('sports', 'climbing', '🧗', 'Climbing'),
  I('sports', 'cycling', '🚴', 'Cycling', 'bike'),
  I('sports', 'snowboard', '🏂', 'Snowboard', 'snow'),
  I('sports', 'skates', '⛸️', 'Ice skating'),
  I('sports', 'fishing', '🎣', 'Fishing'),
  I('sports', 'kite', '🪁', 'Kite'),
  I('sports', 'yoga', '🧘‍♀️', 'Yoga', 'calm'),
  I('sports', 'horseriding', '🏇', 'Horse riding'),
  I('space', 'rocket', '🚀', 'Rocket'),
  I('space', 'alien', '👽', 'Alien', 'ufo'),
  I('space', 'ufo', '🛸', 'UFO', 'flying saucer'),
  I('space', 'planet', '🪐', 'Planet', 'saturn'),
  I('space', 'moon', '🌙', 'Moon', 'night'),
  I('space', 'star', '⭐', 'Star'),
  I('space', 'comet', '☄️', 'Comet'),
  I('space', 'astronaut', '🧑‍🚀', 'Astronaut'),
  I('space', 'earth', '🌍', 'Earth', 'world'),
  I('space', 'globe', '🌎', 'Globe', 'world'),
  I('space', 'sparkstar', '🌟', 'Glowing star'),
  I('space', 'shootingstar', '🌠', 'Shooting star'),
  I('space', 'galaxy', '🌌', 'Galaxy', 'milky way'),
  I('space', 'satellite', '🛰️', 'Satellite'),
  I('space', 'telescope', '🔭', 'Telescope'),
  I('space', 'crystal', '🔮', 'Crystal ball', 'magic'),
  I('space', 'wand', '🪄', 'Magic wand', 'magic'),
  I('space', 'castle', '🏰', 'Castle', 'fantasy'),
  I('space', 'dragonface', '🐲', 'Dragon face', 'fantasy'),
  I('space', 'sword', '⚔️', 'Swords', 'fantasy'),
  I('space', 'shield', '🛡️', 'Shield', 'fantasy'),
  I('space', 'witch', '🧙‍♀️', 'Witch', 'wizard magic'),
  I('weather', 'sun', '☀️', 'Sun', 'sunny'),
  I('weather', 'rainbow', '🌈', 'Rainbow'),
  I('weather', 'cloud', '☁️', 'Cloud'),
  I('weather', 'lightning', '⚡', 'Lightning', 'bolt'),
  I('weather', 'snowflake', '❄️', 'Snowflake', 'winter'),
  I('weather', 'snowman', '⛄', 'Snowman', 'winter'),
  I('weather', 'tornado', '🌪️', 'Tornado'),
  I('weather', 'umbrella', '☂️', 'Umbrella', 'rain'),
  I('weather', 'fullmoon', '🌕', 'Full moon'),
  I('weather', 'sunface', '🌞', 'Sun face'),
  I('weather', 'rain', '🌧️', 'Rain'),
  I('weather', 'wave', '🌊', 'Wave', 'ocean sea'),
  I('weather', 'droplet', '💧', 'Droplet', 'water'),
  I('weather', 'volcano', '🌋', 'Volcano'),
  I('weather', 'mountain', '⛰️', 'Mountain', 'hike'),
  I('weather', 'tree', '🌳', 'Tree'),
  I('weather', 'pine', '🌲', 'Pine tree', 'forest'),
  I('weather', 'palm', '🌴', 'Palm tree', 'beach'),
  I('weather', 'leaf', '🍃', 'Leaves'),
  I('weather', 'maple', '🍁', 'Maple leaf', 'fall autumn'),
  I('weather', 'mushroom', '🍄', 'Mushroom'),
  I('weather', 'rose', '🌹', 'Rose', 'flower'),
  I('symbols', 'heart', '❤️', 'Heart', 'love'),
  I('symbols', 'fire', '🔥', 'Fire', 'hot'),
  I('symbols', 'sparkles', '✨', 'Sparkles', 'magic'),
  I('symbols', 'crown', '👑', 'Crown', 'king queen'),
  I('symbols', 'gem', '💎', 'Gem', 'diamond'),
  I('symbols', 'music', '🎵', 'Music', 'note'),
  I('symbols', 'game', '🎮', 'Game', 'controller'),
  I('symbols', 'art', '🎨', 'Art', 'paint'),
  I('symbols', 'flower', '🌸', 'Blossom', 'flower'),
  I('symbols', 'sunflower', '🌻', 'Sunflower', 'flower'),
  I('symbols', 'clover', '🍀', 'Clover', 'luck'),
  I('symbols', 'cactus', '🌵', 'Cactus', 'desert'),
  I('symbols', 'orangeheart', '🧡', 'Orange heart', 'love'),
  I('symbols', 'yellowheart', '💛', 'Yellow heart', 'love'),
  I('symbols', 'greenheart', '💚', 'Green heart', 'love'),
  I('symbols', 'blueheart', '💙', 'Blue heart', 'love'),
  I('symbols', 'purpleheart', '💜', 'Purple heart', 'love'),
  I('symbols', 'blackheart', '🖤', 'Black heart', 'love'),
  I('symbols', 'whiteheart', '🤍', 'White heart', 'love'),
  I('symbols', 'brownheart', '🤎', 'Brown heart', 'love'),
  I('symbols', 'sparklingheart', '💖', 'Sparkling heart', 'love'),
  I('symbols', 'twohearts', '💕', 'Two hearts', 'love'),
  I('symbols', 'hundred', '💯', '100'),
  I('symbols', 'thumbsup', '👍', 'Thumbs up'),
  I('symbols', 'peace', '✌️', 'Peace'),
  I('symbols', 'rock', '🤘', 'Metal horns'),
  I('symbols', 'clap', '👏', 'Clap'),
  I('symbols', 'muscle', '💪', 'Strong', 'flex'),
  I('symbols', 'pray', '🙏', 'Thanks', 'pray'),
  I('symbols', 'eyes', '👀', 'Eyes'),
  I('symbols', 'bell', '🔔', 'Bell'),
  I('symbols', 'gift', '🎁', 'Gift', 'present'),
  I('symbols', 'confetti', '🎉', 'Party popper', 'celebrate'),
  I('symbols', 'guitar', '🎸', 'Guitar', 'music'),
  I('symbols', 'headphones', '🎧', 'Headphones', 'music'),
  I('symbols', 'camera', '📷', 'Camera', 'photo'),
  I('symbols', 'book', '📚', 'Books', 'read'),
  I('symbols', 'bulb', '💡', 'Light bulb', 'idea'),
  I('symbols', 'key', '🔑', 'Key'),
  I('symbols', 'anchor', '⚓', 'Anchor'),
  I('symbols', 'yinyang', '☯️', 'Yin yang'),
  I('faces', 'smile', '😀', 'Smile', 'happy'),
  I('faces', 'cool', '😎', 'Cool', 'sunglasses'),
  I('faces', 'wink', '😉', 'Wink'),
  I('faces', 'nerd', '🤓', 'Nerd', 'glasses'),
  I('faces', 'starstruck', '🤩', 'Star-struck'),
  I('faces', 'robot', '🤖', 'Robot'),
  I('faces', 'ghost', '👻', 'Ghost', 'boo'),
  I('faces', 'cowboy', '🤠', 'Cowboy', 'hat'),
  I('faces', 'ninja', '🥷', 'Ninja'),
  I('faces', 'wizard', '🧙', 'Wizard', 'magic'),
  I('faces', 'grin', '😁', 'Grin'),
  I('faces', 'laugh', '😂', 'Laughing', 'lol'),
  I('faces', 'joy', '🤣', 'Rolling', 'rofl'),
  I('faces', 'halo', '😇', 'Angel', 'halo'),
  I('faces', 'inlove', '😍', 'Heart eyes', 'love'),
  I('faces', 'kiss', '😘', 'Kiss'),
  I('faces', 'tongue', '😜', 'Silly', 'tongue'),
  I('faces', 'zany', '🤪', 'Zany', 'crazy'),
  I('faces', 'thinking', '🤔', 'Thinking'),
  I('faces', 'sleepy', '😴', 'Sleepy', 'sleep'),
  I('faces', 'party', '🥳', 'Party face', 'celebrate'),
  I('faces', 'hug', '🤗', 'Hug'),
  I('faces', 'shush', '🤫', 'Shush', 'quiet'),
  I('faces', 'mindblown', '🤯', 'Mind blown'),
  I('faces', 'smirk', '😏', 'Smirk'),
  I('faces', 'chill', '😌', 'Relieved', 'calm'),
  I('faces', 'devil', '😈', 'Devil', 'imp'),
  I('faces', 'clown', '🤡', 'Clown'),
  I('faces', 'skull', '💀', 'Skull'),
  I('faces', 'poop', '💩', 'Poo', 'poop'),
  I('faces', 'alien2', '👾', 'Pixel alien', 'game'),
  I('faces', 'jackolantern', '🎃', 'Pumpkin', 'halloween'),
  I('faces', 'santa', '🎅', 'Santa', 'christmas'),
  I('people', 'mom', '👩', 'Woman', 'mom mother'),
  I('people', 'dad', '👨', 'Man', 'dad father'),
  I('people', 'kid', '🧒', 'Child', 'kid'),
  I('people', 'baby', '👶', 'Baby'),
  I('people', 'girl', '👧', 'Girl'),
  I('people', 'boy', '👦', 'Boy'),
  I('people', 'grandma', '👵', 'Grandma', 'older woman'),
  I('people', 'grandpa', '👴', 'Grandpa', 'older man'),
  I('people', 'personblond', '👱', 'Blond person'),
  I('people', 'beard', '🧔', 'Beard'),
  I('people', 'princess', '👸', 'Princess', 'royal'),
  I('people', 'prince', '🤴', 'Prince', 'royal'),
  I('people', 'superhero', '🦸', 'Superhero', 'hero'),
  I('people', 'fairy', '🧚', 'Fairy', 'magic'),
  I('people', 'mermaid', '🧜‍♀️', 'Mermaid', 'sea'),
  I('people', 'vampire', '🧛', 'Vampire'),
  I('people', 'elf', '🧝', 'Elf'),
  I('people', 'genie', '🧞', 'Genie', 'magic'),
  I('people', 'zombie', '🧟', 'Zombie'),
  I('people', 'cook', '🧑‍🍳', 'Cook', 'chef'),
  I('people', 'farmer', '🧑‍🌾', 'Farmer'),
  I('people', 'mechanic', '🧑‍🔧', 'Mechanic'),
  I('people', 'scientist', '🧑‍🔬', 'Scientist'),
  I('people', 'artist', '🧑‍🎨', 'Artist', 'painter'),
  I('people', 'pilot', '🧑‍✈️', 'Pilot', 'plane'),
  I('people', 'firefighter', '🧑‍🚒', 'Firefighter'),
  I('people', 'doctor', '🧑‍⚕️', 'Doctor', 'health'),
  I('people', 'teacher', '🧑‍🏫', 'Teacher', 'school'),
  I('people', 'student', '🧑‍🎓', 'Graduate', 'student school'),
  I('people', 'detective', '🕵️', 'Detective', 'spy'),
  I('people', 'dancer', '💃', 'Dancer', 'dance'),
  I('people', 'lotus', '🧘', 'Meditating', 'yoga calm'),
  I('places', 'house', '🏠', 'House', 'home'),
  I('places', 'tent', '⛺', 'Tent', 'camp'),
  I('places', 'beach', '🏖️', 'Beach'),
  I('places', 'island', '🏝️', 'Island'),
  I('places', 'ferris', '🎡', 'Ferris wheel', 'fair'),
  I('places', 'rollercoaster', '🎢', 'Roller coaster'),
  I('places', 'circus', '🎪', 'Circus tent'),
  I('places', 'statue', '🗽', 'Statue of Liberty', 'nyc'),
  I('places', 'tower', '🗼', 'Tower', 'tokyo'),
  I('places', 'bridge', '🌉', 'Bridge'),
  I('places', 'school2', '🏫', 'School'),
  I('places', 'hospital', '🏥', 'Hospital'),
  I('places', 'stadium', '🏟️', 'Stadium'),
  I('places', 'sunrise', '🌅', 'Sunrise'),
  I('places', 'citynight', '🌃', 'City at night'),
  I('places', 'flagusa', '🇺🇸', 'US flag', 'usa america'),
  I('places', 'flagcanada', '🇨🇦', 'Canada flag'),
  I('places', 'flagmexico', '🇲🇽', 'Mexico flag'),
  I('places', 'flaguk', '🇬🇧', 'UK flag', 'britain'),
  I('places', 'flagrainbow', '🏳️‍🌈', 'Rainbow flag', 'pride'),
  I('places', 'flagchecker', '🏁', 'Chequered flag', 'race'),
  I('places', 'flagpirate', '🏴‍☠️', 'Pirate flag'),
  I('places', 'flagred', '🚩', 'Red flag'),
  I('places', 'compass', '🧭', 'Compass'),
  I('places', 'map', '🗺️', 'World map'),
];

const BY_ID = new Map(ICONS.map((i) => [i.id, i]));

/**
 * Ring colours. `hue` is the same `H S%` string the map's positional palette
 * uses, so `--h` takes either. No row (null) means "the automatic hue by list
 * position", exactly the colour everybody had before icons existed.
 */
export const RINGS: ReadonlyArray<{ key: string; word: string; hue: string }> = [
  { key: 'sky', word: 'Sky', hue: '200 85%' },
  { key: 'pink', word: 'Pink', hue: '322 60%' },
  { key: 'mint', word: 'Mint', hue: '150 52%' },
  { key: 'violet', word: 'Violet', hue: '268 70%' },
  { key: 'teal', word: 'Teal', hue: '186 70%' },
  { key: 'amber', word: 'Amber', hue: '42 92%' },
  { key: 'coral', word: 'Coral', hue: '8 82%' },
  { key: 'lime', word: 'Lime', hue: '88 60%' },
  { key: 'blue', word: 'Blue', hue: '225 80%' },
  { key: 'rose', word: 'Rose', hue: '350 75%' },
];
const RING_BY_KEY = new Map(RINGS.map((r) => [r.key, r]));

export const iconDef = (id: unknown): IconDef | null => (typeof id === 'string' ? BY_ID.get(id) ?? null : null);
export const ringDef = (key: unknown): { key: string; word: string; hue: string } | null =>
  (typeof key === 'string' ? RING_BY_KEY.get(key) ?? null : null);

/** What a /api/v1/people row carries. Null halves are "not chosen". */
export interface ResolvedIcon {
  icon: { id: string; emoji: string; label: string } | null;
  ring: { key: string; hue: string } | null;
}

export function resolve(row: { icon: string | null; ring: string | null } | undefined): ResolvedIcon {
  const d = iconDef(row?.icon ?? null);
  const r = ringDef(row?.ring ?? null);
  return { icon: d ? { id: d.id, emoji: d.emoji, label: d.label } : null, ring: r ? { key: r.key, hue: r.hue } : null };
}

/**
 * The chooser's first tab, "Suggested". A pet (a tracker with no person
 * behind it — Miley's collar) gets the animals first, dogs leading; a person
 * gets a mix. Every id must be in ICONS (a test holds it).
 */
export const SUGGESTED: Readonly<{ pet: readonly string[]; person: readonly string[] }> = {
  pet: ['dog', 'hound', 'poodle', 'guidedog', 'servicedog', 'paw', 'bone', 'cat', 'cat2', 'blackcat',
    'bunny', 'hamster', 'horse', 'chick', 'fox', 'bear', 'lion', 'tiger', 'panda', 'unicorn', 'dino', 'heart', 'star', 'sparkles'],
  person: ['smile', 'cool', 'starstruck', 'nerd', 'fox', 'unicorn', 'cat', 'panda', 'rocket', 'astronaut', 'star', 'rainbow',
    'heart', 'fire', 'crown', 'sparkles', 'car', 'bike', 'run', 'coffee', 'pizza', 'music', 'game', 'flower', 'sunflower', 'ninja', 'wizard', 'robot'],
};

/** Everything the chooser needs, in one payload. */
export const catalog = () => ({
  cats: ICON_CATS,
  icons: ICONS.map(({ id, emoji, label, cat, tags }) => ({ id, emoji, label, cat, tags: tags || '' })),
  rings: RINGS,
  suggest: SUGGESTED,
});

/**
 * Who may set a person's icon: that person, for themselves, or an admin, for
 * anybody they can see — INCLUDING a tracker with no login of its own (the
 * dog's collar): an icon is household decoration, not a privacy decision, so
 * nothing about having no phone behind it makes it off-limits. Visibility is
 * the caller's job (maySeePerson) and is checked first, so a hidden person is
 * a 404 before this is ever asked.
 */
export const mayEditIcon = (principal: { user: string; role: string }, personKey: string): boolean =>
  principal.role === 'admin' || principal.user === personKey;

export class PersonIcons {
  private db: Database.Database;
  private cache: Map<string, { icon: string | null; ring: string | null }> | null = null;

  constructor(dataDir: string, private readonly now: () => number = Date.now) {
    this.db = new Database(join(dataDir, 'casa.db'));
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS person_icons (
        person     TEXT PRIMARY KEY,
        icon       TEXT,
        ring       TEXT,
        updated_ms INTEGER NOT NULL,
        updated_by TEXT
      );
    `);
  }

  private rows(): Map<string, { icon: string | null; ring: string | null }> {
    if (!this.cache) {
      this.cache = new Map((this.db.prepare('SELECT person,icon,ring FROM person_icons').all() as Array<{ person: string; icon: string | null; ring: string | null }>)
        .map((r) => [r.person, { icon: r.icon, ring: r.ring }]));
    }
    return this.cache;
  }

  of(person: string): ResolvedIcon {
    return resolve(this.rows().get(person));
  }

  /** The emoji alone, for a push. Empty when none is chosen. */
  emojiOf(person: string): string {
    return this.of(person).icon?.emoji ?? '';
  }

  /**
   * Set (or clear, with both null) one person's choice. Throws on an id the
   * catalog does not know: the route answers 400 before reaching here, so a
   * throw is a programming error, not user input.
   */
  set(person: string, icon: string | null, ring: string | null, by: string): ResolvedIcon {
    if (icon !== null && !iconDef(icon)) throw new Error(`unknown icon: ${icon}`);
    if (ring !== null && !ringDef(ring)) throw new Error(`unknown ring: ${ring}`);
    if (icon === null && ring === null) {
      this.db.prepare('DELETE FROM person_icons WHERE person=?').run(person);
    } else {
      this.db.prepare(`INSERT INTO person_icons (person,icon,ring,updated_ms,updated_by) VALUES (?,?,?,?,?)
        ON CONFLICT(person) DO UPDATE SET icon=excluded.icon, ring=excluded.ring, updated_ms=excluded.updated_ms, updated_by=excluded.updated_by`)
        .run(person, icon, ring, this.now(), by);
    }
    this.cache = null;
    return this.of(person);
  }

  close(): void { this.db.close(); }
}
