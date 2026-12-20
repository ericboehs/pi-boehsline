# image-paths

An image path typed or pasted in the terminal is attached for the agent, the same as a pasted image, while the path text stays in the prompt so the agent knows where the file is.

Local absolute paths (`/Users/...`, `/tmp/...`, `/var/folders/...`) and `~/...` paths count, in quotes or with backslash-escaped spaces, as terminals paste dragged files. A path inside backticks or a code fence is left alone. The file must exist, be a regular file under 20 MB, have an image extension (png, jpg, jpeg, gif, webp, heic) and matching magic bytes. At most 5 images attach per message, resized for the current model the way pi resizes pasted images, with a notice: "Attached 2 images from paths".

The agent sees the path text and the image. The image is copied into the session message when sent, so a later-deleted screenshot still shows in Botsun and the terminal.
