import { db } from './src/database/db';
import { runAutoMatching } from './src/matcher';

async function main() {
  try {
    const { matched, considered } = await runAutoMatching('900997767');
    console.log(`Matched ${matched} of ${considered} eligible transactions`);
  } catch {
    process.exitCode = 1;
  } finally {
    await db.end();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
