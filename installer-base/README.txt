Patchbay Gateway - Claude Desktop setup
=======================================

This connects your Claude Desktop app to your organisation's MCP gateway.

TO INSTALL:
  1. Unzip this whole folder somewhere (e.g. your Desktop).
  2. Quit Claude Desktop (right-click the tray icon -> Quit).
  3. Double-click "Install.bat".
  4. If Windows shows a blue "Windows protected your PC" box, click
     "More info" -> "Run anyway" (this is normal for in-house tools).
  5. Follow the prompt, then open Claude Desktop again.

That's it. Nothing else needs to be installed - Node.js and everything
else is included in this bundle.

Your personal access token is baked into params.json in this folder. Don't
share this bundle with anyone else - each person gets their own.

The installer shows which Claude config file it changed. If something goes
wrong, your previous config is saved next to it, with the date and time in the
name: "claude_desktop_config.json.<date>-<time>.bak".
