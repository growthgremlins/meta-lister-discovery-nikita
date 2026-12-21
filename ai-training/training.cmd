@echo off
rem Windows (engineers): same as ./training on a Mac.
node --disable-warning=ExperimentalWarning "%~dp0app\cli.mjs" %*
