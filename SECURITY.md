# Security policy

## Report a vulnerability

Use GitHub's private vulnerability reporting: open the **Security** tab of this repository and choose **Report a vulnerability**. Do not open a public issue for a security problem.

Say which version you used, what an attacker needs, and what they get. A small example that shows it helps the most. Leave real data and real credentials out.

## Supported versions

Fixes go into the latest version.

## What the tool is for

But Why is a development tool. Do not run it on a production system. When `NODE_ENV` is `production`, it watches nothing.

It runs inside your app's Node processes and sees the queries, parameters and results that pass through them. It keeps them in memory on your computer and listens on `127.0.0.1` only. To let several terminals share one history, it writes a small file with the address and a token into your temporary folder, one for each version of But Why that is running. It also opens its own connection to your database, with your app's settings, and only reads.

On a computer that others share, know this: whoever can open your app's port can also ask the tool where a value they name came from, without the app's login.

Problems that break these limits are in scope, for example another machine or another website reaching the history, or a masked value showing up in the copied text.
