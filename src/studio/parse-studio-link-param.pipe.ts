import { BadRequestException, Injectable, PipeTransform } from '@nestjs/common';
import { StudioLinkParam, parseStudioLinkParam } from './studio-link-param';

/** Studio readable links: the `:id` of a playlist, release or track read.
 *  It takes a uuid, a bare 8 hex code or `<name>-<code>`, so an old uuid
 *  link and a readable link both resolve. Which item it names is the
 *  service's question (`readByStudioLinkParam`). */
@Injectable()
export class ParseStudioLinkParamPipe implements PipeTransform<
  string,
  StudioLinkParam
> {
  transform(value: string): StudioLinkParam {
    const linkParam = parseStudioLinkParam(value);
    if (!linkParam) {
      throw new BadRequestException(
        'Validation failed (a Studio link id is expected)',
      );
    }
    return linkParam;
  }
}
