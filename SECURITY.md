# Security policy

## Report a vulnerability

Use GitHub's private vulnerability reporting: open the **Security** tab of this repository and choose **Report a vulnerability**. Do not open a public issue for a security problem.

Say which version you used, what an attacker needs, and what they get. A small example that shows it helps the most. Leave real data and real credentials out.

## Supported versions

Fixes go into the latest version.

## What the tool is for

But Why is a development tool. Do not run it on a production system. When `NODE_ENV` is `production`, it watches nothing. In Django it also switches off with `DEBUG = False` [[CHECK: fix round 1 of is/asgi]]. Flask and FastAPI have no such sign, so never put the command in front of a production server.

It runs inside the Node and Python processes of your app and sees the queries, parameters and results that pass through them. It keeps them in memory on your computer and listens on `127.0.0.1` only. To let several terminals share one history, it writes a small file with the address and a token into your temporary folder, one for each version of But Why that is running. On Windows, if `TEMP` leads out of your own user folder, it uses the usual one in there. It also opens its own connection to your database, with your app's settings, and only reads.

The script in the page asks its questions at your app's own address, and your app may be open to others: through a tunnel, a port forward or the development server's network address. So the tool answers only a browser that has shown that it runs on your computer. It shows that by getting a key at the tool's own port. No other computer can reach that port, and it gives nothing to a page that does not come from your computer. The key is random, and what the tool puts into your app's environment does not lead to it. A page whose Content-Security-Policy forbids that asks you to confirm it once in a new tab. The key then goes into a cookie that no script can read and that is sent with nothing but questions to the tool.

Know this:

- Whoever can use your computer can also ask the tool, without the app's login. So can every script that runs in your app's own page.
- If you forward all ports of your computer, or the tool's own port too, that protection is gone.

Problems that break these limits are in scope, for example another computer or another website reaching the history, or a masked value showing up in the copied text.
