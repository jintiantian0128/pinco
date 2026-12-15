Component({
  properties: {
    command: {
      type: Object,
      observer(command) {
        if (!command || this.data.editors[0]?.id === command.id) return
        // Recreate only for an explicit replace/clear/focus command. Setting the
        // old bound value again (especially '') cannot reliably clear native edits.
        this.setData({ editors: [command] })
      },
    },
  },
  data: {
    editors: [{ id: 0, value: '', focus: false, start: -1, end: -1 }],
  },
  methods: {
    emitDraftEvent(kind, event) {
      const commandId = event.currentTarget.dataset.commandId
      if (commandId !== this.data.editors[0]?.id) return
      // Never setData(value/selection/focus) from a native editing event.
      this.triggerEvent('draft' + kind, { ...event.detail, commandId })
    },
    onInput(event) { this.emitDraftEvent('edit', event) },
    onBlur(event) { this.emitDraftEvent('final', event) },
    onCompositionEnd(event) { this.emitDraftEvent('final', event) },
    onConfirm(event) { this.emitDraftEvent('confirm', event) },
    onSelection(event) { this.emitDraftEvent('selection', event) },
  },
})
