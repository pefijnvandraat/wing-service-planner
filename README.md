# FOH Service Planner

FOH Service Planner turns Planning Center Services plans into front-of-house
cue sheets and can capture and intentionally send selected Behringer WING
settings over a local network.

**Preview:** the shared Planning Center OAuth application has not been
configured or verified with a real account. This is not yet a ready-to-use
multi-church release.

## Windows installer

[Download the preview installer](dist/FOH-Service-Planner-Setup-PREVIEW.exe?raw=1)
for 64-bit Windows. It includes Node.js; users do not need to install Node.js.

Build on 64-bit Windows with Node.js 18 or later, PowerShell 7, and the .NET
Framework C# compiler:

```powershell
npm run build:windows
npm run test:windows-installer
```

The preview installer appears in `dist\FOH-Service-Planner-Setup-PREVIEW.exe`.
It bundles Node.js, installs for the current Windows user, and does not
include your local plans or credentials. The installer is not code-signed, so
Windows may display a warning.

For OAuth, the application publisher must register **one public OAuth
application** with Planning Center, configure the callback
`http://127.0.0.1:4173/oauth/callback`, and supply its public client ID at
build time:

```powershell
$env:FOH_PUBLIC_CLIENT_ID = "the-publishers-public-client-id"
npm run build:windows
```

The resulting `dist\FOH-Service-Planner-Setup.exe` is not a validated release
until real Planning Center authorization and callback support are tested.
Never put an OAuth client secret into the installer or source code. Each
church authorizes its own account; access tokens remain in memory until the
planner closes.

The preview also offers a personal-access-token mode for local testing.
**Planning Center's developer terms prohibit personal access tokens in
distributed desktop apps, including when users create their own tokens.**
Use OAuth for a distributed multi-church app. See
[Planning Center authentication](https://api.planningcenteronline.com/docs/overview/authentication)
and its [developer terms](https://api.planningcenteronline.com/docs/developer-terms).
Personal tokens entered in the launcher are held in memory and must be
re-entered after restart. Saved plans are separated by token ID.

## Using the planner

1. Start the installed planner and keep its control window open.
2. Connect an authorized Planning Center account.
3. Choose a service type and plan, then edit and save cues.
4. Enter the WING's IPv4 address and port, normally 2223, to pull settings.
5. Review the saved settings before explicitly sending them to the mixer.

WING OSC uses unauthenticated UDP on the local network. Restrict access to a
trusted network and verify settings on the console. FX recall is disabled in
local sign-in modes until integer parameter handling is verified.

## Development

The project has no third-party Node.js dependencies. Run its tests with:

```powershell
npm test
```

Do not commit `.env` files, tokens, local plans, user lists, or mixer presets.
Build output is ignored by default; the published preview installer is tracked
explicitly.

## License

MIT; see [LICENSE](LICENSE).
