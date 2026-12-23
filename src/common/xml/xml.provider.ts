import { FactoryProvider } from '@nestjs/common';
import { XMLParser } from 'fast-xml-parser';

export const XML_PARSER = 'XML_PARSER';

export const XMLParserProvider: FactoryProvider = {
  provide: XML_PARSER,
  useFactory: () =>
    new XMLParser({
      attributeNamePrefix: '',
      textNodeName: '$text',
      ignoreAttributes: false,
      // Text stays text: a post titled `2007` would otherwise be a number
      parseTagValue: false,
      // Also numeric entities: the feed writes an apostrophe as `&#8217;`
      htmlEntities: true,
      // The news feed's items, which would otherwise be an object when the feed holds one
      isArray: (_tagName, jPath) => jPath === 'rss.channel.item',
    }),
};
