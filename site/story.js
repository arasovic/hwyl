// The story: who says what to whom, and what happens then. No looks and no timing in here.
// Each step is one thing:
//   alone            You write this to every agent in its own window. What they answer is in agents.js.
//   point            The sentence of the page that the next steps show, counted from 0. Who presses it sees the story from here.
//   join             The chats become one. Your message goes to these now.
//   from, to, text   A message. `borders` are where the versions meet because of it, as parts of the screen.
//   measure          The agent who shows the size of the window, or false when that is over.
//   ask              A command that an agent (`from`) wants to run. It waits for your answer.
//   answered         The answer, and the steps that follow it.
//   end              The page is finished, and you can ask something. The version of this agent stays at the edge of the screen.
//   over             The version of this agent takes the page. This step and the ones above make the answers too.
// `at` names the moment after a step. The page stands still there with ?at=talk in its address, for pictures and checks.
// A text can be a function of what is true on this screen, see `facts` in show.js. By its name in `now` show.js finds it again, to change it with the screen or to see if it is there.
import { agents } from './agents.js'

const sides = {
  dark: {
    winner: 'codex', loser: 'claude',
    argument: [
      { by: 'loser', text: 'You made it dark?', borders: [.46, .74] },
      { by: 'winner', text: 'It is for developers.', borders: [.24, .80] },
      { by: 'loser', text: 'Some of them go outside.', borders: [.68, .86], at: 'talk' },
    ],
    all: [0, 1], live: 'And dark.', draft: 'A dark one.', bye: 'Enjoy the cave.', instead: 'Or someone who works at night.',
  },
  light: {
    winner: 'claude', loser: 'codex',
    argument: [
      { by: 'loser', text: 'You made it light?', borders: [.24, .74] },
      { by: 'winner', text: 'It is easier to read.', borders: [.46, .80] },
      { by: 'loser', text: 'Not at three in the morning.', borders: [.13, .88], at: 'talk' },
    ],
    all: [1, 1], live: 'And light.', draft: 'A light one.', bye: 'Enjoy the glare.', instead: 'Or someone who sleeps at night.',
  },
}

// The spaces in the size do not break.
const tested = (is, word = 'Tested') => `${word} at ${is.width}\u00a0by\u00a0${is.height}.${is.whole ? ' Nothing is cut off.' : ''}`

export const story = scheme => {
  const { winner, loser, argument, all, live, draft } = sides[scheme]
  return [
    { alone: 'Build this page.', at: 'open' },
    { point: 0 },
    { join: 'everyone' },
    { point: 1 },
    ...argument.map(({ by, ...said }) => by === 'loser' ? { from: loser, to: winner, ...said } : { from: winner, to: loser, ...said }),
    { from: 'pi', to: 'both', text: `This screen is set to ${scheme}.` },
    { from: winner, to: loser, text: 'Told you.', borders: all },
    { point: 2 },
    { measure: 'pi' },
    { from: 'pi', to: loser, text: tested, now: 'size', at: 'test' },
    { measure: false },
    { point: 3 },
    { ask: 'git push origin main', from: loser, at: 'ask' },
    {
      answered: 'git push origin main',
      yes: [{ from: loser, to: 'you', text: 'It is live.' }, { from: winner, to: 'you', text: live }],
      no: [{ from: loser, to: 'you', text: 'It stays a draft.' }, { from: winner, to: 'you', text: draft }],
    },
    { end: loser },
    { from: loser, to: 'you', text: is => `My version is still there, ${places[is.side]}. ${is.finger ? 'Tap' : 'Pull'} it.`, now: 'side', at: 'end' },
  ]
}

// Said once, when you pull the strip before you ask something. `back` has the page now, `gone` had it before.
export const pulled = (scheme, back, gone) => [
  { from: back, to: 'you', text: 'Thank you.', now: 'thanks' },
  { from: gone, to: 'you', text: sides[scheme].bye },
]

// Said on the finished page when the window has another size.
export const resized = { from: 'pi', to: 'you', text: is => tested(is, 'Tested again'), now: 'again' }

// Said on the finished page when the screen gets another setting. In each version it is the one who made it that says it.
export const switched = { from: 'both', text: 'Told you.', now: 'look', by: Object.entries(sides).map(([look, { winner, loser }]) => ({ look: `for-${look}`, from: winner, to: loser })) }

// Said when you have copied the command. It has the same name as the answer that has these commands too, so that nobody says them while you can read them.
const code = command => `<code translate="no">${command}</code>`, more = code('hwyl setup') + code('hwyl open')
export const copied = scheme => ({ from: sides[scheme].winner, to: 'you', text: `<span>Two more and we are real.</span>${more}`, now: 'more' })

// What you can ask on the finished page, and what the agents say then. The facts are those of the README.
export const questions = scheme => {
  const { winner, loser, instead } = sides[scheme], everyone = new Intl.ListFormat('en-GB').format(agents.map(agent => agent.name))
  return {
    'What can it do?': [
      { from: winner, to: 'you', text: `We are ${everyone}. One of us writes, one reviews, one tests.` },
      { from: loser, to: 'you', text: 'You no longer copy our answers between windows.' },
      { from: 'pi', to: 'you', text: 'You can also ask one of us alone, in a side chat.' },
      { from: loser, to: 'pi', text: 'Did they ask about me?' },
      { from: 'pi', to: loser, text: 'It was a side chat.' },
    ],
    'Is it safe?': [
      { from: winner, to: 'you', text: 'Hwyl runs on your computer, with the accounts you already have.' },
      { from: loser, to: 'you', text: 'We ask before we push, publish, deploy or delete.' },
      { from: 'pi', to: 'you', text: 'It is a seatbelt, not a wall. A script can get past it.' },
      { ask: 'git push --force', from: loser },
      {
        answered: 'git push --force',
        yes: [{ over: loser }, { from: loser, to: winner, text: 'Told you.' }, { from: 'pi', to: 'you', text: 'This is why we ask.' }],
        no: [{ from: loser, to: 'you', text: 'It was a test. You passed.' }, { from: 'pi', to: loser, text: 'I do the testing here.' }],
      },
    ],
    'How do I start?': [
      { from: winner, to: 'you', text: code('npm install -g hwyl') + more, now: 'more' },
      { from: loser, to: 'you', text: 'The second one connects us. The third one opens the chat.' },
      { from: 'pi', to: 'you', text: 'You need Node 22.18 or newer, and one of us.' },
      { from: loser, to: 'you', text: 'Me, for example.' },
      { from: winner, to: loser, text: instead },
    ],
  }
}

// Said below the picture of the app.
export const caption = { from: 'pi', to: 'you', text: '<span>I tested every button.</span> <span>It is a picture.</span>' }

const places = { left: 'on the left', right: 'on the right', top: 'at the top', bottom: 'at the bottom' }

// Every other word that the script puts on the page.
export const words = {
  you: 'You', to: 'to',
  names: { you: 'you', both: 'both', everyone: 'everyone' },
  skip: 'Skip', back: 'Back', watch: 'Watch it from here',
  copied: 'Copied', refused: 'Selected',
  wants: name => `${name} wants to run a command`, yes: 'Allow', no: 'No',
  answered: { yes: 'You allowed', no: 'You did not allow' },
  questions: 'Ask the agents',
  pull: name => `Show the version ${name} made`,
}
