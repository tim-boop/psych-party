# Shoutouts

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

GitHub Pages only serves static files — there is no backend. Instead of a server, the
**host's browser is the authority** and everyone talks through a public MQTT relay over a
plain WebSocket:

```
  Player 2 ──┐
  Player 3 ──┼── WSS ──►  public MQTT relay  ◄── WSS ── host browser (owns state)
  Player 4 ──┘
```

The 4-letter word namespaces the room's topics:

```
shoutouts/<code>/in            players -> host (join, answer, vote, leave)
shoutouts/<code>/out/<token>   host -> one player (that player's view only)
```

**Why a relay and not peer-to-peer.** The first version used WebRTC, which needs NAT
traversal. Every free TURN provider has since shut down (the one it used now resolves to a
blackhole address), so anyone behind carrier-grade NAT could never connect. A WebSocket to
a broker works on any network that allows HTTPS, so there is no NAT to traverse.

Costs: $0 hosting (Pages), $0 relay (public broker, no account, no key), $0 everything else.

**Privacy.** Messages pass through a third-party broker in plain text. The room word is the
only secret — a 4-letter word chosen from ~950 is impractical to stumble on, but this is a
party game, not a secure channel. Don't put anything private in an answer.

**Bring your own relay.** Point the app at any MQTT-over-WebSocket broker with
`?broker=wss://your-broker:port/mqtt`. A tiny private broker removes the third-party hop and
the public-broker reliability ceiling.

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
- **Public brokers are best-effort.** There is no SLA. The app tries three in turn, but if
  the relay is unreachable you'll get an explicit error rather than a spinner.
- **A brand-new player cannot join once a round has started** (rejoining an existing seat is
  fine). Start over with **New game / new word** if someone arrives late.
- With exactly 2 players, both receive the "most votes" bonus every round, since each can
  only vote for the other.

## Choosing the questions

Before creating a game, the host taps **Choose questions** to open the picker:

- every question is listed under its category
- **Select all** / **Clear all** across the whole deck
- tap a category header to include or exclude that entire category
- tap any individual question to toggle just that one

The selection is remembered in the tab, and a game refuses to start with zero questions.

`questions.json` is grouped by category:

```json
[
  { "name": "Food & Drink", "prompts": ["The worst thing to find in {player}'s fridge"] }
]
```

`{player}` is replaced with the subject's name at round time. A flat array of strings still
works — it becomes a single category. There's also a **Question deck** box on the home
screen if you want to paste a completely custom list.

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
| `index.html` | Shell, loads the MQTT client from CDN |
| `app.js` | Game state machine, networking, rendering |
| `styles.css` | Styling |
| `questions.json` | Editable prompt deck |
