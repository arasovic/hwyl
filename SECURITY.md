# Security Policy

## Reporting a vulnerability

Please do not open a public issue for security problems.

Report them privately through GitHub. Go to the [Security tab](https://github.com/arasovic/hwyl/security) and select **Report a vulnerability**.

## What counts

- A web page or another user of the computer can read a chat, write in one, or answer a question that waits for you.
- A message from an agent counts as your approval.
- Hwyl writes a chat, a transcript or its key to a place that others can read.
- Hwyl starts an agent, or a program that a project names, before you said that you trust the folder.

On Linux, the browser gets the address of the page as an argument, which other users of the computer can see. It holds a code that works once and for one minute, so someone who watches for it could be faster than your browser. Then the page tells you that its address has no valid key. On a computer that you share with people you do not trust, run `hwyl close`, delete `~/.hwyl/page.json` and open Hwyl again.

Once Hwyl is closed, a program of another user can take its port. A tab that is still open gives that program nothing. But if you load the page again, you get the page of that program, and your browser can go on showing it when Hwyl is back. So come back with `hwyl open`, not with the reload button. Did you load the page while Hwyl was closed, and saw something else than the error of your browser? Then delete the data of `127.0.0.1` in your browser before you open Hwyl.

Agents run with your user's rights. The settings of a project can name programs that start with them, so say that you trust a folder only when you know who made what is in it. The list of commands they ask about is a seatbelt, and the README says so. A command that is missing from the list is a normal bug, and an open issue is the right place for it.

## Supported versions

Only the latest version receives fixes.
