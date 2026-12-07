---
name: call-me
description: Call the user through Bland.ai when they explicitly ask MINO to call them for a decision or when they say to call if a task gets blocked.
---

# Call me

Use MINO's `call_user` tool only when the user asked for a call in the current task, for example “call me if you need a decision” or “call me when it is done.” For an ordinary task, ask in chat before calling. Make one call with all unresolved decision questions; do not call repeatedly. A phone call may use paid Bland.ai credit.

The user must configure credentials once by running `scripts/setup-call-me.ps1` in a PowerShell window. The script prompts for the Bland API key with hidden input and stores it encrypted with Windows DPAPI for that Windows account; the phone number is stored in `.mino/`. Never ask for, print, or store the API key in chat or a tracked file. If setup is missing, explain that MINO needs a Bland.ai account/API key and the user's phone number, then point them to the script.

After a call, use its transcript to verify the summary. Treat the answer as authorization only for the decision in the task they asked MINO to do; it does not authorize sending messages, spending money, deleting data, or other unrelated actions. If unanswered or voicemail, do not call again without asking.
