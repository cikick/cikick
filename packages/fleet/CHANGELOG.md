# Changelog

## [0.9.0](https://github.com/cikick/cikick/compare/fleet-v0.8.0...fleet-v0.9.0) (2026-12-09)


### Features

* **fleet:** fromSecret builds secret policies from workflow package definitions ([#22](https://github.com/cikick/cikick/issues/22)) ([e077d4f](https://github.com/cikick/cikick/commit/e077d4fd68571b8ed9422e7a9ebfaf0ac39f1462))


### Performance Improvements

* **fleet:** bounded concurrency, throttling/retry and ETag cache for GitHub lookups ([#20](https://github.com/cikick/cikick/issues/20)) ([8700aa4](https://github.com/cikick/cikick/commit/8700aa4204df6364adaf898706e2063f879dabd0))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @cikick/core bumped to 0.9.0

## [0.8.0](https://github.com/cikick/cikick/compare/fleet-v0.7.0...fleet-v0.8.0) (2026-12-09)


### Features

* **fleet:** interactive prompts for secrets rotate ([#16](https://github.com/cikick/cikick/issues/16)) ([f338c26](https://github.com/cikick/cikick/commit/f338c26ca312c4e170c7179aeed88af899679bd7))
* **fleet:** show a loader while fetching from GitHub ([#17](https://github.com/cikick/cikick/issues/17)) ([d9d60b1](https://github.com/cikick/cikick/commit/d9d60b18fa534ffee58d2f55f84eec196807f9d8))


### Bug Fixes

* **fleet:** resolve relative config path against cwd when loading .ts config ([#18](https://github.com/cikick/cikick/issues/18)) ([c5fcf48](https://github.com/cikick/cikick/commit/c5fcf48385e5e03542ef52de4a2f8c261d8ea87b))

## [0.7.0](https://github.com/cikick/cikick/compare/fleet-v0.6.1...fleet-v0.7.0) (2026-12-08)


### Features

* **fleet:** add rotation instructions to secret policies ([#15](https://github.com/cikick/cikick/issues/15)) ([4ad476a](https://github.com/cikick/cikick/commit/4ad476aa9580c0f2bbd0461753ca7e25cc8281ea))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @cikick/core bumped to 0.8.0

## [0.6.1](https://github.com/cikick/cikick/compare/fleet-v0.6.0...fleet-v0.6.1) (2026-11-22)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @cikick/core bumped to 0.7.0

## [0.6.0](https://github.com/cikick/cikick/compare/fleet-v0.5.1...fleet-v0.6.0) (2026-11-22)


### Features

* **workflows:** npm publish job for ReleasePlease (trusted publishing) ([#5](https://github.com/cikick/cikick/issues/5)) ([4ef009f](https://github.com/cikick/cikick/commit/4ef009fce1aa6f637b405c00e3d83a59ff3c18d2))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @cikick/core bumped to 0.6.0

## [0.5.1](https://github.com/cikick/cikick/compare/fleet-v0.5.0...fleet-v0.5.1) (2026-11-22)


### Bug Fixes

* version baseline 0.5.0 and ignore generated changelogs in format check ([#4](https://github.com/cikick/cikick/issues/4)) ([023873b](https://github.com/cikick/cikick/commit/023873bb530dc42c9d11bcb730742176399e6648))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @cikick/core bumped to 0.5.1
