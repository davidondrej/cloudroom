# Operator-published sandbox sites

Agency can publish a built static site from the workspace assigned to an
operator-approved hostname. The source belongs to
`users/<account>/<business>/projects/<project>/dist/`. Core previews continue
to support temporary, paired localhost development. A published site serves
an immutable copy with its own HTTPS origin.

## Publish and serve

The host operator approves the account, business, and project. The pilot uses
the fixed label `sandbox-check`. Its first successful release assigns the
label to that project and subsequent releases enforce the same assignment.

The build runs in the sandbox. Its output must have an `index.html`, contain
only regular files and directories, and use visible ASCII path components
with letters, digits, dots, hyphens, or underscores. A release accepts up to
8,192 entries and 128 MiB, including up to 32 MiB per file. This target is
static only: the publisher rejects PHP-family runtime/source filenames
(`.php`, versioned `.phpN`, `.phtml`, `.pht`, `.phtm`, `.phar`, and
`.phps`, case-insensitively) in both staging and release promotion. It does
not execute PHP or expose those files as downloads. Older releases still
serve their static assets, but requests for those PHP-family files return
404. Explicitly public examples named `example.php.txt` and ordinary
static downloads remain supported. Review all output before publishing;
other filenames are not evidence that their contents are safe to expose.
Dynamic PHP requires a separate, authorized hosting runtime.

The publisher opens each source relative to a held directory descriptor and
copies from the verified file inode. It refuses symlinks, multiply linked
files, special files, oversized outputs, and file or directory changes
observed during copying. Finish the build before publishing. The staging step
creates a protected copy outside the workspace before Docker opens the mount
source. The one-shot publisher runs with network disabled and a read-only
container filesystem. It reads that copy and writes complete revisions to the
named release volume. The first publication makes the complete site directory visible in one rename. Subsequent publications verify the stored owner and change the active pointer atomically.
Asset requests use the active revision. If a release removes an asset that an
older open page still needs, reload the page to load the current release.

The public Rust service mounts the release store read-only. It handles app
hosts before first-party API routing. Published files support GET and HEAD
with content types and revalidation. Unpublished hosts and paths return 404.
Use a trailing slash for directory index URLs, such as `/about/`.
Traefik strips Cookie and Authorization on the pilot host. Admin keeps its
host-only session cookie.

## Inspect an approved release

Run the Core command with the read-only publication store path and the same
approved identifiers used to publish the site. From a native Core build, run:

```sh
cloudroom publish-site status RELEASE_ROOT SLUG ACCOUNT BUSINESS PROJECT
```

Inside the first-party web image, the same command is also available as
`bapx-core publish-site status`; use the image's read-only release-store mount.

The command reports the selected immutable snapshot and its assigned HTTPS
URL or that no snapshot is present. It rejects mismatched ownership and
incomplete release metadata without changing the store. The output does not
confirm DNS, TLS, routing, or public reachability. Verify those separately.

The signed-in account’s Admin menu includes a Websites panel for operators. It reads the pilot’s selected release from this store and shows an empty state before the first publication. New publications record the operator-supplied owner inside the private snapshot metadata. The panel compares that record with the site grant and checks that the selected index can be opened. Historical revisions display their selected revision and identify the missing corroborating record. A store read failure or grant mismatch displays an error. After publication, choose **Open published site** to visit the active pilot in a separate tab. Refresh the panel to check which release is selected.

## One exact-host pilot

Hostinger DNS points `app.bapx.in` and its wildcard to the VPS. The Compose
override routes the exact host `sandbox-check.app.bapx.in` to the existing
Let's Encrypt HTTP-01 resolver. Its documents return 404 until the operator
publishes the first release. Use the [deployment instructions](../../deploy/README.md#publish-the-sandbox-pilot).

A wildcard certificate uses DNS-01 or supplied certificate material.
[Let's Encrypt challenge types](https://letsencrypt.org/docs/challenge-types/)

Tenant-controlled publishing requires account-to-project authorization and
slug allocation. Retain and prune pilot revisions under operator storage
policy.
