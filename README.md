# Psych Party

A free, ad-free browser party game. A daft question is asked about one player, everyone
writes an answer, then everyone votes for their favourite. There is no right answer.

No installs, no accounts, no server bills.

## Play

1. Open the site on any device.
2. One person enters a name and taps **Create a game**. They get a 4-letter code.
3. Everyone else enters that code and joins (up to 10 players).
4. Host taps **Start game**. Rounds rotate through players automatically.

Scoring, per round:

- **+1** for every vote your answer receives.
- **+1** for having the most votes (shared on a tie).

## How it works (and why it's free)

GitHub Pages only serves static files — there is no backend. The game gets around that by
making the **host's browser the server**:

```
Player 2 ─┐
Player 3 ─┼──► HOST BROWSER  (game state, scores, question deck)
Player 4 ─┘         ▲
                    │  everyone loads the same static app from GitHub Pages
```

Players connect straight to the host over WebRTC data channels (PeerJS). The 4-letter code
is the host's peer ID. Nothing is stored anywhere; state lives in the host tab and dies
with it.

Costs: hosting $0 (Pages), signalling $0 (PeerJS public broker), NAT traversal $0
(Google STUN + a free TURN relay). No API keys, no billing account.

## Caveats

- **The host tab must stay open.** Closing it ends the game (the page warns you).
- A minority of mobile networks block direct WebRTC and need the TURN relay. If someone
  can't connect, a mobile hotspot usually fixes it.
- iOS Safari may pause the tab in the background. Keep it foregrounded.
- With exactly 2 players, both receive the "most votes" bonus every round, since each can
  only vote for the other.

## Editing the questions

Two ways.

**In the app:** open the home screen, expand **Question deck**, and paste your own
prompts, one per line. It saves to your browser's local storage and is instantly used for
new games. **Reset** restores the shipped deck.

**In the repo:** `questions.json` is a plain array of prompts. `{player}` is replaced with
the subject's name at round time.

```json
[
  "The worst thing to find in {player}'s fridge",
  "{player}'s go-to karaoke song"
]
```

If the file fails to load, the app falls back to a built-in set of 12 prompts.

## Deploy your own copy

```bash
git clone <your-fork>
# edit questions.json
git add -A && git commit -m "Update questions"
git push
```

Pages redeploys automatically on every push to `main`. No build step, no dependencies to
install.

## Files

| File | Purpose |
| --- | --- |
| `index.html` | Shell, loads PeerJS from CDN |
| `app.js` | Game state machine, networking, rendering |
| `styles.css` | Styling |
| `questions.json` | Editable prompt deck |
