- Datasets: click the dataset name or its pencil to rename it in place. Enter or leaving the field saves, and Esc cancels.
  The remove button on each image works without "Edit dataset". It also works on a dataset that other LoRAs use. It asks first only when ControlPilot cannot tell who uses the dataset.
  The dataset page shows the name, the counts and "Use in a new LoRA" once.
- TagPilot: settings have a close button and close with Esc. DeepDanbooru, which needs no API key, is the default tag model until you pick another. Before its first upload, TagPilot asks once, because DeepDanbooru sends the image to a public Hugging Face Space.
  A caption whose save failed now stays in TagPilot's browser draft and is saved again after a reload and Restore. TagPilot is pinned to vavo/TagPilot#9 (0f53a49).
