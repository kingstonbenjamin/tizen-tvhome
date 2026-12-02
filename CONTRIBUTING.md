# Contributing

Small fixes and new TV tests are welcome.

- **Try your change without a TV:** `sh tools/build-demo.sh`, then serve `docs/` (for example `python3 -m http.server 8766 -d docs`) and open `/demo/`. It shows sample data.
- **Keep it light:** plain JavaScript, no libraries, no fonts, no images in the package. `service/service.js` runs on an old Node: ES5 only.
- **Tested on one TV:** a 2018 Series 7 (Tizen 4.0). Reports from other TVs are very useful; say the model and year.
- **Never commit** tokens, addresses or screenshots of your own home. Use made-up names.
- Open an issue first for anything big.
