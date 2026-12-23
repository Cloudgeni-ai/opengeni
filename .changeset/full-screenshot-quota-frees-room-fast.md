---
"@opengeni/db": patch
---

Keeping a new screenshot no longer slows down when the workspace's image limit is reached. To free room for one image, the database read and sorted every image the workspace keeps, while the chat waited; it now reads only the images that leave (migrations 2162 and 2163). The same images leave in the same order.
