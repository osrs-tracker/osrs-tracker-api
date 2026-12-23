import { BadRequestException, Injectable, PipeTransform } from '@nestjs/common';
import { singleQueryValue } from '../../common/pipes/single-query-value';

const HISCORE_RESOLUTIONS = ['daily', 'weekly'] as const;
/** Which stored history: `daily` is the last 90 days, `weekly` one entry per week from before those. */
export type HiscoreResolution = (typeof HISCORE_RESOLUTIONS)[number];

/** Parses the optional `resolution` query param of a player's hiscore entries: `daily` when absent. */
@Injectable()
export class ParseHiscoreResolutionPipe implements PipeTransform<unknown, HiscoreResolution> {
  transform(value: unknown): HiscoreResolution {
    const resolution = singleQueryValue('resolution', value) ?? 'daily';

    if (!HISCORE_RESOLUTIONS.includes(resolution as HiscoreResolution)) {
      throw new BadRequestException(`Resolution must be one of ${HISCORE_RESOLUTIONS.join(', ')}.`);
    }

    return resolution as HiscoreResolution;
  }
}
