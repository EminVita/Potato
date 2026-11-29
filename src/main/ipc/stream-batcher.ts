import type { AgentEvent, InlineEvent } from '../../shared/protocol'

export class StreamBatcher<Event extends AgentEvent | InlineEvent = AgentEvent> {
  private pending: Event[] = []
  private readonly deltaPositions = new Map<string, number>()
  private timer?: ReturnType<typeof setTimeout>

  constructor(private readonly push: (events: Event[]) => void, private readonly interval = 24) {
    if (!(interval >= 16 && interval <= 33)) throw new RangeError('Batch interval must be 16–33 ms')
  }

  enqueue(event: Event): void {
    if (event.type !== 'text_delta') {
      this.pending.push(event)
      this.flush()
      return
    }
    const position = this.deltaPositions.get(event.streamId)
    const previous = position === undefined ? undefined : this.pending[position]
    if (position !== undefined && previous?.type === 'text_delta') {
      this.pending[position] = { ...previous, ...('seq' in event ? { seq: event.seq } : {}), text: previous.text + event.text }
    } else {
      this.deltaPositions.set(event.streamId, this.pending.length)
      this.pending.push(event)
    }
    this.timer ??= setTimeout(() => this.flush(), this.interval)
  }

  flush(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    if (!this.pending.length) return
    const batch = this.pending
    this.pending = []
    this.deltaPositions.clear()
    this.push(batch)
  }
}
