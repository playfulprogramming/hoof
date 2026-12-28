import type { FastifyPluginAsync } from "fastify";
import { db, postTags, posts } from "@playfulprogramming/db";
import { BRANCH_MAIN } from "@playfulprogramming/common";
import {
	and,
	asc,
	count,
	desc,
	eq,
	inArray,
	isNotNull,
	isNull,
	ne,
	or,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Type, type Static } from "typebox";
import { createImageUrl } from "../../utils.ts";
import { PostBaseSchema } from "./postBaseSchema.ts";
import {
	BranchQueryParamSchema,
	branchFallbackCondition,
	branchFallbackFilter,
	branchesWithFallback,
	pickBranchRows,
} from "./common.ts";

const RELATED_POSTS_LIMIT = 3;

const currentPostTags = alias(postTags, "current_post_tags");

const PostParamsSchema = Type.Object({
	slug: Type.String(),
});

const PostQueryParamsSchema = Type.Object({
	locale: Type.String({ default: "en" }),
	branch: BranchQueryParamSchema,
});

const PostResponseSchema = Type.Intersect(
	[
		PostBaseSchema,
		Type.Object({
			description: Type.String(),
			socialImageUrl: Type.Optional(Type.String()),
			collection: Type.Optional(
				Type.Object({
					slug: Type.String(),
					title: Type.String(),
					chapters: Type.Array(
						Type.Object({
							slug: Type.String(),
							title: Type.String(),
						}),
					),
				}),
			),
			versions: Type.Array(
				Type.Object({
					slug: Type.String(),
					versionName: Type.String(),
					publishedAt: Type.String({ format: "date-time" }),
				}),
			),
			relatedPosts: Type.Array(
				Type.Object({
					slug: Type.String(),
					title: Type.String(),
					authors: PostBaseSchema.properties.authors,
				}),
			),
		}),
	],
	{
		examples: [
			{
				slug: "example-post",
				title: "Example Post",
				description: "A test post",
				bannerUrl: "https://example.test/banner.png",
				socialImageUrl: "https://example.test/social.png",
				wordCount: 1200,
				publishedAt: "2024-01-15T00:00:00.000Z",
				authors: [
					{
						id: "crutchcorn",
						name: "Corbin Crutchley",
						profileImageUrl: "https://example.test/profile.jpg",
					},
				],
				collection: {
					slug: "example-collection",
					title: "Example Collection",
					chapters: [
						{ slug: "example-post", title: "Example Post" },
						{ slug: "example-post-2", title: "Example Post 2" },
					],
				},
				versions: [
					{
						slug: "example-post",
						versionName: "",
						publishedAt: "2024-01-15T00:00:00.000Z",
					},
					{
						slug: "example-post-rewrite",
						versionName: "rewrite",
						publishedAt: "2024-06-01T00:00:00.000Z",
					},
				],
				relatedPosts: [
					{
						slug: "another-post",
						title: "Another Post",
						authors: [
							{
								id: "fennifith",
								name: "James Fenn",
								profileImageUrl: "https://example.test/profile.jpg",
							},
						],
					},
				],
			},
		],
	},
);

type PostResponse = Static<typeof PostResponseSchema>;

const PostErrorResponseSchema = Type.Object({
	error: Type.String(),
});

const postRoutes: FastifyPluginAsync = async (fastify) => {
	fastify.get<{
		Params: Static<typeof PostParamsSchema>;
		Querystring: Static<typeof PostQueryParamsSchema>;
		Reply: PostResponse | { error: string };
	}>(
		"/content/post/:slug",
		{
			schema: {
				description:
					"Fetch a single post, its authors, its collection chapter list, and its other versions",
				params: PostParamsSchema,
				querystring: PostQueryParamsSchema,
				response: {
					200: {
						description: "Successful",
						content: {
							"application/json": { schema: PostResponseSchema },
						},
					},
					404: {
						description: "Post not found",
						content: {
							"application/json": { schema: PostErrorResponseSchema },
						},
					},
				},
			},
		},
		async (request, reply) => {
			const { slug } = request.params;
			const { locale, branch } = request.query;

			// Authors and the collection are read from both the requested branch and
			// main, then narrowed to one row per slug by pickBranchRows.
			const relatedBranches = { in: branchesWithFallback(branch) };

			// Every post slug on the requested branch, published or not. Chapters and
			// versions take the branch's row, or main's only for slugs the branch does
			// not have, so a post the branch moved elsewhere or unpublished stays out.
			const branchPostSlugs =
				branch === BRANCH_MAIN
					? []
					: (
							await db.query.posts.findMany({
								columns: { slug: true },
								where: { locale, branch },
							})
						).map((row) => row.slug);
			const relatedPosts = branchFallbackFilter(branch, branchPostSlugs);

			const findPost = (postBranch: string) =>
				db.query.posts.findFirst({
					where: { slug, locale, branch: postBranch },
					columns: {
						id: true,
						slug: true,
						collectionSlug: true,
						groupId: true,
						title: true,
						description: true,
						bannerImage: true,
						socialImage: true,
						wordCount: true,
						publishedAt: true,
					},
					with: {
						authors: {
							columns: {
								slug: true,
								branch: true,
								name: true,
								profileImage: true,
							},
							where: { branch: relatedBranches },
						},
						collections: {
							columns: { slug: true, branch: true, title: true },
							where: { locale, branch: relatedBranches },
							with: {
								posts: {
									columns: {
										slug: true,
										title: true,
									},
									where: {
										locale,
										...relatedPosts,
										publishedAt: {
											isNotNull: true,
										},
									},
									orderBy: {
										collectionOrder: "asc",
										publishedAt: "asc",
									},
								},
							},
						},
						versions: {
							columns: {
								slug: true,
								versionName: true,
								publishedAt: true,
							},
							where: {
								locale,
								...relatedPosts,
								publishedAt: {
									isNotNull: true,
								},
							},
							orderBy: {
								versionOrder: "asc",
								publishedAt: "asc",
							},
						},
					},
				});

			let post = await findPost(branch);
			if (!post && branch !== BRANCH_MAIN) {
				post = await findPost(BRANCH_MAIN);
			}

			if (!post || post.publishedAt === null) {
				reply.code(404);
				reply.send({ error: "Post not found" });
				return;
			}

			const collectionData = pickBranchRows(post.collections, branch)[0];

			const collection: PostResponse["collection"] = collectionData
				? {
						slug: collectionData.slug,
						title: collectionData.title,
						chapters: collectionData.posts.map((chapter) => ({
							slug: chapter.slug,
							title: chapter.title,
						})),
					}
				: undefined;

			const versions: PostResponse["versions"] = post.versions.map(
				(version) => ({
					slug: version.slug,
					versionName: version.versionName,
					publishedAt: version.publishedAt!.toISOString(),
				}),
			);

			// Rank other posts by how many tags they share with this one, then by
			// newest. The left join keeps posts with no shared tags at a count of
			// zero, so they fill the list when fewer than three posts share tags.
			const currentPostTagList = db
				.select({ tag: currentPostTags.tag })
				.from(currentPostTags)
				.where(eq(currentPostTags.postId, post.id));
			const sharedTagCount = count(postTags.tag);
			const rankedRows = await db
				.select({ id: posts.id, slug: posts.slug, title: posts.title })
				.from(posts)
				.leftJoin(
					postTags,
					and(
						eq(postTags.postId, posts.id),
						inArray(postTags.tag, currentPostTagList),
					),
				)
				.where(
					and(
						ne(posts.slug, post.slug),
						eq(posts.locale, locale),
						branchFallbackCondition(posts, branch, branchPostSlugs),
						isNotNull(posts.publishedAt),
						eq(posts.noindex, false),
						post.collectionSlug
							? or(
									isNull(posts.collectionSlug),
									ne(posts.collectionSlug, post.collectionSlug),
								)
							: undefined,
						post.groupId
							? or(isNull(posts.groupId), ne(posts.groupId, post.groupId))
							: undefined,
					),
				)
				.groupBy(posts.id)
				.orderBy(desc(sharedTagCount), desc(posts.publishedAt), asc(posts.slug))
				.limit(RELATED_POSTS_LIMIT);

			const relatedAuthorRows =
				rankedRows.length === 0
					? []
					: await db.query.posts.findMany({
							columns: { id: true },
							where: { id: { in: rankedRows.map((row) => row.id) } },
							with: {
								authors: {
									columns: {
										slug: true,
										branch: true,
										name: true,
										profileImage: true,
									},
									where: { branch: relatedBranches },
								},
							},
						});
			const authorsByPostId = new Map(
				relatedAuthorRows.map((row) => [row.id, row.authors]),
			);

			const relatedPostsResponse: PostResponse["relatedPosts"] = rankedRows.map(
				(row) => ({
					slug: row.slug,
					title: row.title,
					authors: pickBranchRows(
						authorsByPostId.get(row.id) ?? [],
						branch,
					).map((author) => ({
						id: author.slug,
						name: author.name,
						profileImageUrl: author.profileImage
							? createImageUrl(author.profileImage)
							: undefined,
					})),
				}),
			);

			const response: PostResponse = {
				slug: post.slug,
				title: post.title,
				description: post.description,
				bannerUrl: post.bannerImage
					? createImageUrl(post.bannerImage)
					: undefined,
				socialImageUrl: post.socialImage
					? createImageUrl(post.socialImage)
					: undefined,
				wordCount: post.wordCount,
				publishedAt: post.publishedAt
					? post.publishedAt.toISOString()
					: undefined,
				authors: pickBranchRows(post.authors, branch).map((author) => ({
					id: author.slug,
					name: author.name,
					profileImageUrl: author.profileImage
						? createImageUrl(author.profileImage)
						: undefined,
				})),
				collection,
				versions,
				relatedPosts: relatedPostsResponse,
			};

			reply.code(200);
			reply.send(response);
		},
	);
};

export default postRoutes;
