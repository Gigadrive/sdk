---
'@gigadrive/sdk': minor
---

The first flag decision of a new process is faster:

- A Function gets its rules with one request instead of two. It sends its own ID and secret, and asks for a token only when the API wants one.
- Rules are checked faster, which shows with thousands of flags: a quarter less time in a Function with 5,000 large ones. What is accepted and refused stays the same.
