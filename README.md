# Satoyama Field Notebook

[日本語](README.ja.md) · [Try it locally](docs/TRY_IT.md) · [Features and conditions](docs/FEATURES.md)

In Japan’s *satoyama* landscapes, woods, fields, ponds and villages sit side by side. You spot a flower you can’t name. Write down “five white petals” and keep walking. Later, open the survey to see where and when you found it. Satoyama Field Notebook helps naturalists and citizen science groups keep these observations together.

## What you can try

**The app is under development. The interface is in Japanese.** To explore the source locally, use Docker, Node.js 22.13 or later in the 22.x line and pnpm 10.33.0. Use fictional data in a disposable local environment. There is no hosted demo.

- **Starting from an empty database?** Follow [the local guide](docs/TRY_IT.md) to start the app, create a test account in local Studio, sign in and make a fictional site. Finish by checking the site on the home page. The site form creates a legacy site. A new account cannot start recording observations from this site.
- **Already a contributor to an open local test session?** Use the same guide to save two text observations and find both in the same survey after reloading. The guide includes the Japanese labels. A viewer can read the permitted details. Recording requires a contributor role and an open session.
- **Evaluating for a group?** Check who can manage programs, create sessions, contribute or view records. The local setup does not provision these roles. Plan for database, storage, network and backup costs before running a shared service. Assign responsibility for access reviews and recovery.

## Where a record goes

A new text observation first enters this browser's local queue. A device save message confirms that step. With connectivity and current access, the app attempts to send it to the configured Supabase database. Check the list again online. Keep the same browser profile and origin until you have verified the result. Clearing site data can lose pending work.

An open form and a fresh offline visit behave differently. Do not rely on reopening a survey offline. Use a single tab on one device. Limit the exercise to creating and reading new text entries. Leave saved observations unchanged and avoid concurrent editing. Photo capture through staged workflows, media delivery, preview-only sync, external custody and cleanup are outside this walkthrough. Keep independent copies of originals. A preview or a successful text sync cannot prove an original is safe.

Before sharing any records, check permissions, personal details, sensitive locations and the audience. Creating an observation does not qualify it for a scientific monitoring report.

## Direction

- **Now** · Create a local site. In a prepared session, record and revisit text observations.
- **Next candidate** · Make the first recording session easier to set up and identify.
- **Under consideration** · Help observers return to unfinished notes and distinguish local saves from server receipts.

These are possible improvements, with no delivery dates.

## Help and contributions

For ordinary questions, use [Issues](https://github.com/mizusawatomonao-ctrl/satoyama-field-notebook-oss/issues). Include the version or commit, environment, a fictional example, expected result and actual result. Leave out real records, images, locations, credentials, personal details and raw logs.

Report security or privacy concerns privately through [Security](SECURITY.md). If the reporting button is unavailable, ask only how to contact the maintainer privately. Response times are not guaranteed. See [Contributing](CONTRIBUTING.md) for development, testing and contribution terms.

## Source and licensing

The [MIT License](LICENSE) applies to original work the maintainer can license. Third-party code, documentation, assets and dependencies retain their own terms. See [Third-party notices](THIRD_PARTY_NOTICES.md).

This distribution covers source, configuration, database migrations, tests, documentation and synthetic assets reviewed for distribution. It excludes compiled apps, dependency binaries, real field records and operational materials. This description does not limit the MIT grant. Before distributing a build or serving code to browsers, check the actual components, required notices and corresponding source obligations.
