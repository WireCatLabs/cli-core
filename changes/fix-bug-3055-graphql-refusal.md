### Fixed

- A GraphQL write that the service answered with `success: false` is now a failure with the reason
  `provider.unsuccessful`. Before, the `api` commands and the commands built on them, such as `lnr documents update`,
  printed that answer as a success, because it came with HTTP 200 and no errors.
