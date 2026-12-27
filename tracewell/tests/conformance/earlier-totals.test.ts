/** Projects saved before SAD decision D-54 open as they were saved, on every engine. */
import { opensAsBeforeD54, savedBeforeD54 } from './earlier-totals';
import { defineConformance } from './harness';

defineConformance('a gas step recorded without a rounding gives the rows the values it gave', async (engine, fresh) => {
  const bytes = await savedBeforeD54(engine);
  const opener = await fresh();
  try {
    await opensAsBeforeD54(opener, bytes);
  } finally {
    opener.close();
  }
});
