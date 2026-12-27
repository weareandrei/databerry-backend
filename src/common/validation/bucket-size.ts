import { BadRequestException } from '@nestjs/common'
import { BUCKET_SIZES, type BucketSize } from '../types'

/** `?bucketSize=`: undefined when it isn't given, a 400 when it's unknown. */
export function parseBucketSize(value: string | undefined): BucketSize | undefined {
  if (!value) return undefined
  const size = BUCKET_SIZES.find(s => s === value)
  if (!size) throw new BadRequestException(`bucketSize: must be one of ${BUCKET_SIZES.join(', ')}`)
  return size
}
