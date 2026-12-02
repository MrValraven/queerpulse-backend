import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class PushUnsubscribeDto {
  // SEC-120: the same 1024-character bound `PushSubscribeDto.endpoint` carries,
  // so no endpoint this route could ever match is refused, and a request cannot
  // hand the delete an unbounded string.
  @IsString()
  @IsNotEmpty()
  @MaxLength(1024)
  endpoint!: string;
}
