# Bloodhound

Bloodhound is a free desktop app for browsing SQL databases and data files on macOS. It draws its window directly with the GPU, so large tables scroll smoothly. It is written in [Blood](https://github.com/anomalyco/blood).

You can open SQLite databases, PostgreSQL databases, Parquet files, and CSV or TSV files in one window. Bloodhound also works from the terminal for quick lookups and exports.

![Bloodhound browsing a SQLite database](docs/screenshot.png)

## Download and install

1. Download the latest `Bloodhound-<version>-macos-arm64.dmg` from [Releases](https://github.com/SphericalKat/bloodhound/releases).
2. Open the disk image and drag `Bloodhound.app` into `Applications`.
3. Open `Bloodhound.app` from `Applications`.

Bloodhound needs macOS 15 or later on Apple silicon. The release build is ad-hoc signed and not notarized by Apple. On first launch, right-click `Bloodhound.app`, choose `Open`, and confirm. If macOS still blocks it, run:

```sh
xattr -dr com.apple.quarantine /Applications/Bloodhound.app
```

You can also download the `.zip` archive if you prefer not to use the disk image. Both files have SHA-256 checksums in the matching `.sha256` file.

## What you can do

- Connect to SQLite files (`.db`, `.sqlite`, `.sqlite3`) and PostgreSQL servers (`postgres://user:password@host:5432/database`).
- Browse Parquet, CSV, and TSV files without importing them.
- Open a table, page through rows, filter with a `WHERE` clause, and sort by clicking a column header.
- Select a cell to inspect its full value, type, and size.
- Run SQL from the editor and export results as CSV or JSON.
- Switch between the dark and light themes.
- Save connections and reload past queries.
- Turn on read-only mode to block writes to SQLite and PostgreSQL sources.

## Command line

The packaged app includes the same binary as the desktop window. After `./scripts/package-macos.sh --install`, `~/.local/bin/bloodhound` points to the app binary:

```sh
bloodhound                                              # open the window
bloodhound sales.db                                     # open a SQLite database
bloodhound sales.db --tables
bloodhound sales.db --query "SELECT id, name FROM users ORDER BY id" --format json
bloodhound postgres://user:password@localhost:5432/app --query "SELECT now()" --read-only
bloodhound metrics.csv --browse --format table
bloodhound events.parquet --browse --format csv
bloodhound --help
```

`--format` accepts `table`, `json`, `csv`, or `tsv`. `--browse` works on `.parquet`, `.csv`, and `.tsv` files. Without `--tables`, `--query`, or `--browse`, Bloodhound opens the window.

If you installed the app from the disk image, run it as `/Applications/Bloodhound.app/Contents/MacOS/Bloodhound` or add your own symlink:

```sh
mkdir -p ~/.local/bin
ln -sfn /Applications/Bloodhound.app/Contents/MacOS/Bloodhound ~/.local/bin/bloodhound
```

## Build from source

Bloodhound needs macOS 15 or later, Apple silicon, the Xcode Command Line Tools, Python 3, and Blood `0.0.22`. Install Blood from [anomalyco/blood](https://github.com/anomalyco/blood) and make sure `blood` is on your `PATH`.

```sh
blood pkg fetch
blood check
blood test
blood lint model.blood sqlite_source.blood pg_source.blood file_source.blood export.blood store.blood theme.blood grid.blood app.blood main.blood
./scripts/package-macos.sh 0.1.0
```

The packaging script builds `dist/Bloodhound.app`, draws and compiles the app icon with `scripts/gen-icon.py`, ad-hoc signs the bundle, and writes these files to `dist/`:

- `Bloodhound-<version>-macos-arm64.dmg`
- `Bloodhound-<version>-macos-arm64.zip`
- `Bloodhound-<version>-macos-arm64.sha256`

Pass `--install` to copy the app to `/Applications/Bloodhound.app` and link `~/.local/bin/bloodhound` in one step:

```sh
./scripts/package-macos.sh 0.1.0 --install
```

## License

MIT. See [LICENSE](LICENSE).
