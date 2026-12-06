import { Effect } from 'effect';
import { Command } from 'effect/cli';
import { debugConfigCommand } from './config';

const debugBase = Command.make('debug', {}, () => Effect.void);

export const debugCommand = debugBase.pipe(Command.withSubcommands([debugConfigCommand]));
