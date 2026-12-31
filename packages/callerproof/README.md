# callerproof

Find out which consumers your library change breaks, before you merge it.

CallerProof records the calls your consumers make while their tests run, replays them against your change,
and shows each one that now behaves differently, with a script that proves it where one can be written.

```sh
npm install -g ./packages/callerproof   # from a clone; not on npm yet
callerproof init your-org/web-app   # in your library, naming who uses it
callerproof check
```

Needs Node.js 22.12 or newer and Docker or bubblewrap.

Documentation, examples and the source are at <https://github.com/rishabh0049/CallerProof>.

## Programmatic use

```js
import { check, loadConfig, openLedger, renderMarkdown } from 'callerproof';

const { config, baseDir } = await loadConfig('callerproof.config.json');
const ledger = openLedger(config, baseDir);
try {
  const run = await check({ config, baseDir, ledger });
  console.log(renderMarkdown(run));
} finally {
  await ledger.close();
}
```

## License

Apache-2.0
