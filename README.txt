Triad Realms - server with accounts and multiplayer

Render:
  1. upstash.com: create a Redis database. Copy UPSTASH_REDIS_REST_URL and
     UPSTASH_REDIS_REST_TOKEN from its REST section.
  2. Upload server.js, index.html, package.json and README.txt to your GitHub repository.
  3. Render: New > Web Service > your repository.
     Build command: npm install     Start command: node server.js
     Health check path: /health
  4. Environment: add both Upstash values with those exact names.
     Optional: MAX_PLAYERS (default 40).
  5. Deploy. Never put the token in GitHub.

At home (Node 18 or newer): node server.js, then open http://localhost:3000

Notes:
  - There is no password reset.
  - The server runs monsters, combat, loot, shops and fishing. Duels are off for now.
  - Run one Render instance only: the world lives in memory.
