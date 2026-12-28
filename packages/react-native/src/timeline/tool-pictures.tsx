/* ----------------------------------------------------------------------------
   The pictures a tool returned (a screenshot, an image it read), in its opened
   row. They are kept with the session and have no link, so the client reads the
   bytes and picture-store.ts keeps them; a tap opens the full-screen viewer.
   -------------------------------------------------------------------------- */
import type { RetainedArtifactReference } from "@opengeni/sdk";
import { useOpenGeniText } from "@opengeni/react/messages";
import {
  createSessionRetainedScreenshotLoader,
  type RetainedScreenshotLoaderClient,
} from "@opengeni/react/timeline-model";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Image, Pressable, View } from "react-native";
import type { NativeToolPicturesRenderer } from "./activity";
import { GoneToolPicture } from "./gone-tool-picture";
import { NativeImageViewer, type NativeViewerImage } from "./image-viewer";
import {
  dropPicture,
  holdPicture,
  keepPictureBytes,
  keptPicture,
  pictureId,
} from "./picture-store";
import { useNativeTimelineTheme } from "./theme";

/** Where the pictures of this chat's tool calls are read from. */
export type NativeToolPictureSource = {
  client: RetainedScreenshotLoaderClient;
  workspaceId: string;
  sessionId: string;
};

/** `renderToolPictures` for a timeline whose chat this client reads. */
export function createToolPicturesRenderer(
  source: NativeToolPictureSource,
): NativeToolPicturesRenderer {
  return ({ pictures, title }) => (
    <ToolPictures source={source} pictures={pictures} title={title} />
  );
}

function viewerImage(
  source: NativeToolPictureSource,
  picture: RetainedArtifactReference,
  alt: string,
): NativeViewerImage {
  const id = pictureId(
    source.client,
    source.workspaceId,
    `${source.sessionId}/${picture.artifactId}`,
  );
  const load = createSessionRetainedScreenshotLoader(
    source.client,
    source.workspaceId,
    source.sessionId,
  );
  return {
    url: "",
    alt,
    id,
    onPhoneOnly: true,
    link: () =>
      keepPictureBytes(id, picture.contentType, async () => {
        const bytes = await load(picture, new AbortController().signal);
        if (!bytes) throw new Error("The picture is no longer kept.");
        return bytes;
      }),
  };
}

function ToolPictures({
  source,
  pictures,
  title,
}: {
  source: NativeToolPictureSource;
  pictures: readonly RetainedArtifactReference[];
  /** What the row says the tool did, which is what the pictures show. */
  title: string;
}) {
  const t = useOpenGeniText();
  const [opened, setOpened] = useState<number | null>(null);
  const [index, setIndex] = useState(0);
  const { client, workspaceId, sessionId } = source;
  const images = useMemo(
    () =>
      pictures.map((picture, position) =>
        viewerImage(
          { client, workspaceId, sessionId },
          picture,
          pictures.length > 1
            ? `${title}, ${t("timeline.toolRenderers.imageIndex", { index: position + 1 })}`
            : title,
        ),
      ),
    [client, workspaceId, sessionId, pictures, title, t],
  );
  return (
    <View style={{ gap: 8 }}>
      {images.map((image, position) => (
        <ToolPicture
          key={image.id}
          image={image}
          picture={pictures[position]!}
          onOpen={() => {
            setIndex(position);
            setOpened(position);
          }}
        />
      ))}
      <NativeImageViewer
        images={images}
        index={index}
        visible={opened !== null}
        onClose={() => setOpened(null)}
      />
    </View>
  );
}

function ToolPicture({
  image,
  picture,
  onOpen,
}: {
  image: NativeViewerImage;
  picture: RetainedArtifactReference;
  onOpen: () => void;
}) {
  const theme = useNativeTimelineTheme();
  const id = image.id!;
  const [uri, setUri] = useState(() => keptPicture(id));
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const link = image.link!;
  useEffect(() => holdPicture(id), [id]);
  useEffect(() => {
    let active = true;
    link({ refresh: attempt > 0 }).then(
      (next) => active && setUri(next),
      () => active && setFailed(true),
    );
    return () => {
      active = false;
    };
  }, [attempt, link]);
  const failedToDraw = useCallback(() => {
    dropPicture(id);
    setUri(null);
    setFailed(true);
  }, [id]);
  if (failed) {
    return (
      <GoneToolPicture
        onRetry={() => {
          setFailed(false);
          setAttempt((value) => value + 1);
        }}
      />
    );
  }
  const { width, height } = picture.dimensions ?? { width: 4, height: 3 };
  return (
    <Pressable
      accessibilityRole="imagebutton"
      accessibilityLabel={image.alt}
      disabled={!uri}
      onPress={onOpen}
      style={{
        width: "100%",
        aspectRatio: width / Math.max(1, height),
        maxHeight: 460,
        borderRadius: 12,
        overflow: "hidden",
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: theme.colors["surface-2"],
      }}
    >
      {uri ? (
        <Image
          source={{ uri }}
          resizeMode="contain"
          accessibilityIgnoresInvertColors
          onError={failedToDraw}
          style={{ width: "100%", height: "100%" }}
        />
      ) : (
        <ActivityIndicator size="small" color={theme.colors["fg-subtle"]} />
      )}
    </Pressable>
  );
}
