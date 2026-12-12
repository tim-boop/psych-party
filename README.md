# Psych Party

A free, ad-free browser party game. A daft question is asked about one player, everyone
writes an answer, then everyone votes for their favourite. There is no right answer.

No installs, no accounts, no server bills.

## Play

1. Open the site on any device.
2. One person enters a name, picks a **round count** (3, 5, 7, 10 or no limit), and taps
   **Create a game**. They get a 4-letter code.
3. Everyone else enters that code and joins (up to 10 players).
4. Host taps **Start game**. Rounds rotate through players automatically, and the game ends
   itself after the last round.

The host can change the round count in the lobby right up until the game starts. The
subject always rotates, so everyone gets a turn being written about.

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

## Refreshes, drops and reconnects

Identity is a per-tab token rather than a connection id, so recovery works:

- **Player refreshes mid-game** → reconnects to the same seat, keeps their score and any
  answer or vote they already submitted. Automatic.
- **Player's connection drops** → they get a "Reconnecting…" screen and retry for 45
  seconds before giving up.
- **Host refreshes mid-game** → the game state is snapshotted to the tab's session storage
  and restored, and the host reclaims the *same* game code. Players reconnect by
  themselves, usually within a few seconds.
- **The subject disconnects before answering** → the host can "Skip this round" instead of
  deadlocking. Round rotation automatically skips disconnected players.
- **End game** is available from every phase, not just the results screen.

What still ends the game: **closing the tab entirely** (session storage dies with it), or a
host that never comes back within the retry window.

## Caveats

- **Keep the host tab open.** Refreshing is survivable; closing is not.
- A minority of mobile networks block direct WebRTC and need the TURN relay. If someone
  can't connect, a mobile hotspot usually fixes it.
- iOS Safari may pause the tab in the background. Keep it foregrounded.
- A brand-new player cannot join once a round has started (rejoining an existing seat is
  fine). Start over with **New game / new code** if someone arrives late.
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
