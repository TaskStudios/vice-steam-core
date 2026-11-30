// steamcmd stand-in for tests (ported from Buhar). "+quit" alone = self-update only.
const args = process.argv.slice(2);
const say = (t) => process.stdout.write(t + "\n");
say("Steam Console Client (c) Valve Corporation - version 1773188060");
say("-- type 'quit' to exit --");
if (process.env.FAKE_EXIT) process.exit(+process.env.FAKE_EXIT);
if (!args.includes("+login")) process.exit(0);
say("Loading Steam API...OK");
say(`Logging in user '${args[args.indexOf("+login") + 1]}' to Steam Public...OK`);
