### Fixed

- **An `api` call with no body schema and no flag that refers to a schema no longer loads the service's generated
  schemas.** The group loaded the whole schemas module before every call, though only such a flag or body is checked
  against it. GitHub's is 1.7 MB: in gthb it was about 80 ms of an `api repos get` before its first request
  ([cli-core#3734](https://github.com/WireCatLabs/cli-core/issues/3734)). A flag or body that names a schema is still
  checked as before.
